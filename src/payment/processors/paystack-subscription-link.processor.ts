import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { PrismaService } from '@/prisma/prisma.service';
import { EmailService } from '@/platform-email/email.service';
import {
  PAYSTACK_LIVE_SUBSCRIPTION_STATUSES,
  PaystackPaymentProvider,
} from '../providers/paystack-payment.provider';
import { JOB_NAMES, QUEUE_NAMES } from '@/queues/queue.constants';
import {
  PaymentTaskJobData,
  PaystackSubscriptionCancelJobData,
  PaystackSubscriptionLinkJobData,
} from '@/queues/queue.service';
import { getErrorMessage } from '@/common/utils/error.util';

@Processor(QUEUE_NAMES.PAYMENT_TASKS)
export class PaystackSubscriptionLinkProcessor extends WorkerHost {
  private readonly logger = new Logger(PaystackSubscriptionLinkProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paystackProvider: PaystackPaymentProvider,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<PaymentTaskJobData> | undefined, error: Error) {
    if (!job || job.name !== JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION) return;

    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) return;

    const { customerId, subscriptionCode } =
      job.data as PaystackSubscriptionCancelJobData;

    this.logger.error(
      `Gave up cancelling replaced Paystack subscription ${subscriptionCode} for customer ${customerId} after ${job.attemptsMade} attempts: ${error.message}`,
    );

    const alertEmail = this.configService.get<string>('ADMIN_EMAIL');
    if (!alertEmail) {
      this.logger.warn(
        'ADMIN_EMAIL is not set; no alert sent for failed Paystack cancellation',
      );
      return;
    }

    try {
      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { email: true },
      });

      await this.emailService.sendPaystackCancelFailedAlert({
        to: alertEmail,
        customerId,
        customerEmail: customer?.email ?? null,
        subscriptionCode,
        attempts: job.attemptsMade,
        error: error.message,
      });
    } catch (err) {
      this.logger.error(
        `Failed to send Paystack cancel-failed alert for ${subscriptionCode}: ${getErrorMessage(err)}`,
      );
    }
  }

  async process(job: Job<PaymentTaskJobData>) {
    if (job.name === JOB_NAMES.LINK_PAYSTACK_SUBSCRIPTION) {
      return this.linkSubscription(job.data as PaystackSubscriptionLinkJobData);
    }

    if (job.name === JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION) {
      return this.cancelReplacedSubscription(
        job.data as PaystackSubscriptionCancelJobData,
      );
    }
  }

  private async linkSubscription(data: PaystackSubscriptionLinkJobData) {
    const { customerId, customerCode, customerNumericId, plan } = data;

    try {
      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: {
          id: true,
          email: true,
          plan: true,
          providerSubscriptionId: true,
        },
      });

      if (!customer) {
        this.logger.warn(`Customer ${customerId} not found, skipping link`);
        return;
      }

      if (customer.plan !== plan) {
        this.logger.warn(
          `Customer ${customer.email} is now on ${customer.plan}, skipping link for ${plan}`,
        );
        return;
      }

      const sub = await this.paystackProvider.findActiveSubscriptionByCustomer(
        customerNumericId ?? customerCode,
        plan,
      );

      if (!sub) {
        throw new Error(
          `No active Paystack subscription found for customer ${customerCode} on plan ${plan}`,
        );
      }

      if (
        customer.providerSubscriptionId &&
        customer.providerSubscriptionId !== sub.subscriptionCode
      ) {
        this.logger.warn(
          `Replacing stale subscription ${customer.providerSubscriptionId} with ${sub.subscriptionCode} for customer ${customer.email}`,
        );
      }

      await this.prisma.customer.update({
        where: { id: customer.id },
        data: {
          providerSubscriptionId: sub.subscriptionCode,
          nextBillingDate: sub.nextBillingDate,
          subscriptionEndDate: sub.nextBillingDate,
          ...(sub.nextBillingDate && { usageResetAt: sub.nextBillingDate }),
        },
      });

      this.logger.log(
        `Linked Paystack subscription ${sub.subscriptionCode} for customer ${customer.email}`,
      );
    } catch (err) {
      this.logger.error(
        `Subscription link job failed for ${customerId}: ${getErrorMessage(err)}`,
      );
      throw err;
    }
  }

  private async cancelReplacedSubscription(
    data: PaystackSubscriptionCancelJobData,
  ) {
    const { customerId, subscriptionCode } = data;

    const sub =
      await this.paystackProvider.getSubscriptionByCode(subscriptionCode);

    if (!sub) {
      throw new Error(
        `Could not fetch replaced Paystack subscription ${subscriptionCode} for customer ${customerId}`,
      );
    }

    if (!PAYSTACK_LIVE_SUBSCRIPTION_STATUSES.includes(sub.status)) {
      this.logger.log(
        `Replaced Paystack subscription ${subscriptionCode} already ${sub.status}, nothing to cancel`,
      );
      return;
    }

    try {
      await this.paystackProvider.cancelSubscription(subscriptionCode);
      this.logger.log(
        `Cancelled replaced Paystack subscription ${subscriptionCode} for customer ${customerId}`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to cancel replaced Paystack subscription ${subscriptionCode} for customer ${customerId}: ${getErrorMessage(err)}`,
      );
      throw err;
    }
  }
}
