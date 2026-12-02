import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '@/platform-email/email.service';
import { Job } from 'bullmq';
import { PaystackSubscriptionLinkProcessor } from './paystack-subscription-link.processor';
import { PrismaService } from '@/prisma/prisma.service';
import { PaystackPaymentProvider } from '../providers/paystack-payment.provider';
import { JOB_NAMES } from '@/queues/queue.constants';
import {
  createMockPrismaService,
  type MockedPrismaService,
} from '../../../test/helpers/test-utils';

const makeJob = (name: string, data: object) => ({ name, data }) as Job<any>;

describe('PaystackSubscriptionLinkProcessor', () => {
  let processor: PaystackSubscriptionLinkProcessor;
  let prisma: MockedPrismaService;

  const mockPaystackProvider = {
    findActiveSubscriptionByCustomer: jest.fn(),
    getSubscriptionByCode: jest.fn(),
    cancelSubscription: jest.fn(),
  };

  const mockEmailService = { sendPaystackCancelFailedAlert: jest.fn() };
  const mockConfigService = { get: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaystackSubscriptionLinkProcessor,
        { provide: PrismaService, useValue: createMockPrismaService() },
        { provide: PaystackPaymentProvider, useValue: mockPaystackProvider },
        { provide: EmailService, useValue: mockEmailService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    processor = module.get(PaystackSubscriptionLinkProcessor);
    prisma = module.get(PrismaService);
  });

  afterEach(() => jest.resetAllMocks());

  describe('onFailed', () => {
    const failedJob = (
      name: string,
      attemptsMade: number,
      attempts = 10,
    ): Job<any> =>
      ({
        name,
        attemptsMade,
        opts: { attempts },
        data: { customerId: 'customer-123', subscriptionCode: 'SUB_old' },
      }) as Job<any>;

    it('does nothing while retries remain', async () => {
      mockConfigService.get.mockReturnValue('admin@example.com');

      await processor.onFailed(
        failedJob(JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION, 9),
        new Error('timeout'),
      );

      expect(
        mockEmailService.sendPaystackCancelFailedAlert,
      ).not.toHaveBeenCalled();
    });

    it('ignores failures of other jobs', async () => {
      mockConfigService.get.mockReturnValue('admin@example.com');

      await processor.onFailed(
        failedJob(JOB_NAMES.LINK_PAYSTACK_SUBSCRIPTION, 10),
        new Error('not found'),
      );

      expect(
        mockEmailService.sendPaystackCancelFailedAlert,
      ).not.toHaveBeenCalled();
    });

    it('alerts the admin after the final attempt', async () => {
      mockConfigService.get.mockReturnValue('admin@example.com');
      prisma.customer.findUnique.mockResolvedValue({
        email: 'customer@example.com',
      });

      await processor.onFailed(
        failedJob(JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION, 10),
        new Error('Paystack 503'),
      );

      expect(
        mockEmailService.sendPaystackCancelFailedAlert,
      ).toHaveBeenCalledWith({
        to: 'admin@example.com',
        customerId: 'customer-123',
        customerEmail: 'customer@example.com',
        subscriptionCode: 'SUB_old',
        attempts: 10,
        error: 'Paystack 503',
      });
    });

    it('skips the alert when ADMIN_EMAIL is not set', async () => {
      mockConfigService.get.mockReturnValue(undefined);

      await processor.onFailed(
        failedJob(JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION, 10),
        new Error('Paystack 503'),
      );

      expect(
        mockEmailService.sendPaystackCancelFailedAlert,
      ).not.toHaveBeenCalled();
    });

    it('does not throw when sending the alert fails', async () => {
      mockConfigService.get.mockReturnValue('admin@example.com');
      prisma.customer.findUnique.mockResolvedValue(null);
      mockEmailService.sendPaystackCancelFailedAlert.mockRejectedValue(
        new Error('queue down'),
      );

      await expect(
        processor.onFailed(
          failedJob(JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION, 10),
          new Error('Paystack 503'),
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('cancel-paystack-subscription', () => {
    const job = makeJob(JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION, {
      customerId: 'customer-123',
      subscriptionCode: 'SUB_old',
    });

    it.each(['active', 'attention'])(
      'should cancel the replaced subscription when it is %s',
      async (status) => {
        mockPaystackProvider.getSubscriptionByCode.mockResolvedValue({
          subscriptionCode: 'SUB_old',
          status,
        });

        await processor.process(job);

        expect(mockPaystackProvider.cancelSubscription).toHaveBeenCalledWith(
          'SUB_old',
        );
      },
    );

    it.each(['non-renewing', 'cancelled', 'completed'])(
      'should skip cancellation when the subscription is already %s',
      async (status) => {
        mockPaystackProvider.getSubscriptionByCode.mockResolvedValue({
          subscriptionCode: 'SUB_old',
          status,
        });

        await processor.process(job);

        expect(mockPaystackProvider.cancelSubscription).not.toHaveBeenCalled();
      },
    );

    it('should throw so BullMQ retries when the subscription cannot be fetched', async () => {
      mockPaystackProvider.getSubscriptionByCode.mockResolvedValue(null);

      await expect(processor.process(job)).rejects.toThrow(
        'Could not fetch replaced Paystack subscription SUB_old',
      );
      expect(mockPaystackProvider.cancelSubscription).not.toHaveBeenCalled();
    });

    it('should rethrow so BullMQ retries when Paystack rejects the cancel', async () => {
      mockPaystackProvider.getSubscriptionByCode.mockResolvedValue({
        subscriptionCode: 'SUB_old',
        status: 'active',
      });
      mockPaystackProvider.cancelSubscription.mockRejectedValue(
        new Error('Failed to cancel subscription'),
      );

      await expect(processor.process(job)).rejects.toThrow(
        'Failed to cancel subscription',
      );
    });
  });

  describe('link-paystack-subscription', () => {
    it('should link the active subscription when none is stored', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        id: 'customer-123',
        email: 'c@example.com',
        plan: 'STARTUP',
        providerSubscriptionId: null,
      });
      const next = new Date('2026-12-23');
      mockPaystackProvider.findActiveSubscriptionByCustomer.mockResolvedValue({
        subscriptionCode: 'SUB_new',
        nextBillingDate: next,
      });

      await processor.process(
        makeJob(JOB_NAMES.LINK_PAYSTACK_SUBSCRIPTION, {
          customerId: 'customer-123',
          customerCode: 'CUS_abc',
          customerNumericId: 42,
          plan: 'STARTUP',
        }),
      );

      expect(
        mockPaystackProvider.findActiveSubscriptionByCustomer,
      ).toHaveBeenCalledWith(42, 'STARTUP');
      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: {
          providerSubscriptionId: 'SUB_new',
          nextBillingDate: next,
          subscriptionEndDate: next,
          usageResetAt: next,
        },
      });
    });
  });

  describe('link-paystack-subscription reconciliation', () => {
    const job = makeJob(JOB_NAMES.LINK_PAYSTACK_SUBSCRIPTION, {
      customerId: 'customer-123',
      customerCode: 'CUS_abc',
      customerNumericId: 42,
      plan: 'STARTUP',
    });

    it('should replace a stale stored code with the live subscription', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        id: 'customer-123',
        email: 'c@example.com',
        plan: 'STARTUP',
        providerSubscriptionId: 'SUB_old_cancelled',
      });
      mockPaystackProvider.findActiveSubscriptionByCustomer.mockResolvedValue({
        subscriptionCode: 'SUB_new',
        nextBillingDate: null,
      });

      await processor.process(job);

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: {
          providerSubscriptionId: 'SUB_new',
          nextBillingDate: null,
          subscriptionEndDate: null,
        },
      });
    });

    it('should throw so BullMQ retries when Paystack has no active subscription yet', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        id: 'customer-123',
        email: 'c@example.com',
        plan: 'STARTUP',
        providerSubscriptionId: null,
      });
      mockPaystackProvider.findActiveSubscriptionByCustomer.mockResolvedValue(
        null,
      );

      await expect(processor.process(job)).rejects.toThrow(
        'No active Paystack subscription found for customer CUS_abc on plan STARTUP',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should skip when the customer is no longer on the plan being linked', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        id: 'customer-123',
        email: 'c@example.com',
        plan: 'FREE',
        providerSubscriptionId: null,
      });

      await processor.process(job);

      expect(
        mockPaystackProvider.findActiveSubscriptionByCustomer,
      ).not.toHaveBeenCalled();
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });
  });

  it('should ignore unknown job names', async () => {
    await processor.process(makeJob('something-else', {}));

    expect(mockPaystackProvider.getSubscriptionByCode).not.toHaveBeenCalled();
    expect(prisma.customer.findUnique).not.toHaveBeenCalled();
  });
});
