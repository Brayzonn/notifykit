import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PaystackWebhookHandler } from './paystack-webhook.handler';
import { BillingService } from '@/billing/billing.service';
import { PrismaService } from '@/prisma/prisma.service';
import { EmailService } from '@/platform-email/email.service';
import { PaystackPaymentProvider } from '../providers/paystack-payment.provider';
import { QueueService } from '@/queues/queue.service';
import { PaymentWebhookEventService } from '../payment-webhook-event.service';
import { createMockCustomer } from '../../../test/helpers/mock-factories';
import {
  createMockPrismaService,
  createMockConfigService,
  createMockEmailService,
  type MockedPrismaService,
  type MockedConfigService,
  type MockedEmailService,
} from '../../../test/helpers/test-utils';
import {
  PaymentProvider,
  CustomerPlan,
  SubscriptionStatus,
} from '@/generated/prisma/client';

type MockedBillingService = {
  handleSubscriptionActivated: jest.Mock;
  handleSubscriptionCancelled: jest.Mock;
  handleRenewalCharge: jest.Mock;
};

const PAYSTACK_SECRET = 'test-paystack-secret';
const INDIE_PLAN_CODE = 'PLN_indie_123';
const STARTUP_PLAN_CODE = 'PLN_startup_456';

const buildPayload = (event: object): Buffer =>
  Buffer.from(JSON.stringify(event));

const computeSignature = (payload: Buffer): string =>
  crypto.createHmac('sha512', PAYSTACK_SECRET).update(payload).digest('hex');

const sign = (event: object) => {
  const payload = buildPayload(event);
  return { payload, signature: computeSignature(payload) };
};

const makeEvent = (type: string, data: object = {}) => ({ event: type, data });

describe('PaystackWebhookHandler', () => {
  let handler: PaystackWebhookHandler;
  let billingService: MockedBillingService;
  let prisma: MockedPrismaService;
  let configService: MockedConfigService;
  let emailService: MockedEmailService;

  const mockBillingService: MockedBillingService = {
    handleSubscriptionActivated: jest.fn(),
    handleSubscriptionCancelled: jest.fn(),
    handleRenewalCharge: jest.fn(),
  };

  const mockPrismaService = createMockPrismaService();
  const mockConfigService = createMockConfigService();
  const mockEmailService = createMockEmailService();
  const mockPaystackProvider = {
    getPlanCode: jest.fn(),
    getSubscriptionByCode: jest.fn(),
    findActiveSubscriptionByCustomer: jest.fn(),
  };
  const mockQueueService = {
    schedulePaystackSubscriptionLink: jest
      .fn()
      .mockResolvedValue({ id: 'fake-job' }),
    schedulePaystackSubscriptionCancel: jest
      .fn()
      .mockResolvedValue({ id: 'fake-cancel-job' }),
  };
  const mockWebhookEventLog = {
    markProcessed: jest.fn().mockResolvedValue(true),
    unmarkProcessed: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.useFakeTimers();

    mockConfigService.get.mockImplementation((key: string) => {
      const config: Record<string, string> = {
        PAYSTACK_SECRET_KEY: PAYSTACK_SECRET,
        PAYSTACK_INDIE_PLAN_ID: INDIE_PLAN_CODE,
        PAYSTACK_STARTUP_PLAN_ID: STARTUP_PLAN_CODE,
      };
      return config[key];
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaystackWebhookHandler,
        { provide: BillingService, useValue: mockBillingService },
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EmailService, useValue: mockEmailService },
        { provide: PaystackPaymentProvider, useValue: mockPaystackProvider },
        { provide: QueueService, useValue: mockQueueService },
        { provide: PaymentWebhookEventService, useValue: mockWebhookEventLog },
      ],
    }).compile();

    handler = module.get<PaystackWebhookHandler>(PaystackWebhookHandler);
    billingService = module.get(BillingService);
    prisma = module.get(PrismaService);
    configService = module.get(ConfigService);
    emailService = module.get(EmailService);

    mockWebhookEventLog.markProcessed.mockResolvedValue(true);
    mockQueueService.schedulePaystackSubscriptionLink.mockResolvedValue({
      id: 'fake-job',
    });
    mockQueueService.schedulePaystackSubscriptionCancel.mockResolvedValue({
      id: 'fake-cancel-job',
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.resetAllMocks();
  });

  describe('Signature Verification', () => {
    it('should throw when PAYSTACK_SECRET_KEY is not configured', async () => {
      configService.get.mockReturnValue(undefined);
      const { payload, signature } = sign(makeEvent('charge.success'));

      await expect(handler.handle(payload, signature)).rejects.toThrow(
        'PAYSTACK_SECRET_KEY not configured',
      );
    });

    it('should throw UnauthorizedException for an invalid signature', async () => {
      const { payload } = sign(makeEvent('charge.success'));

      await expect(handler.handle(payload, 'bad_signature')).rejects.toThrow(
        'Invalid webhook signature',
      );
    });

    it('should process the event when the signature is valid', async () => {
      const { payload, signature } = sign(makeEvent('unknown.event'));

      const result = await handler.handle(payload, signature);

      expect(result).toEqual({ received: true });
    });
  });

  describe('charge.success', () => {
    const baseData = {
      reference: 'ref_123',
      metadata: { customerId: 'customer-123', plan: CustomerPlan.INDIE },
      customer: {
        email: 'customer@example.com',
        customer_code: 'CUS_abc123',
        id: 42,
      },
      plan: { plan_code: INDIE_PLAN_CODE, name: 'Indie' },
    };

    it('should call handleSubscriptionActivated and schedule a delayed link job for an initial activation', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          id: 'customer-123',
          subscriptionStatus: SubscriptionStatus.EXPIRED,
          plan: CustomerPlan.FREE,
          providerSubscriptionId: null,
        }),
      );

      const { payload, signature } = sign(
        makeEvent('charge.success', baseData),
      );

      await handler.handle(payload, signature);

      expect(billingService.handleSubscriptionActivated).toHaveBeenCalledWith(
        'customer-123',
        {
          providerSubscriptionId: null,
          providerCustomerId: 'CUS_abc123',
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.PAYSTACK,
          nextBillingDate: null,
        },
      );
      expect(
        mockQueueService.schedulePaystackSubscriptionLink,
      ).toHaveBeenCalledWith({
        customerId: 'customer-123',
        customerCode: 'CUS_abc123',
        customerNumericId: 42,
        plan: CustomerPlan.INDIE,
        chargeReference: 'ref_123',
      });
      expect(billingService.handleRenewalCharge).not.toHaveBeenCalled();
    });

    it('should call handleRenewalCharge when the customer is already ACTIVE on the same plan with a linked subscription', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          id: 'customer-123',
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          plan: CustomerPlan.INDIE,
          providerSubscriptionId: 'SUB_abc',
        }),
      );
      mockPaystackProvider.getSubscriptionByCode.mockResolvedValue({
        subscriptionCode: 'SUB_abc',
        nextBillingDate: new Date('2026-06-04'),
        status: 'active',
        planCode: INDIE_PLAN_CODE,
      });

      const { payload, signature } = sign(
        makeEvent('charge.success', baseData),
      );

      await handler.handle(payload, signature);

      expect(billingService.handleRenewalCharge).toHaveBeenCalledWith(
        'customer-123',
        new Date('2026-06-04'),
      );
      expect(billingService.handleSubscriptionActivated).not.toHaveBeenCalled();
      expect(
        mockQueueService.schedulePaystackSubscriptionLink,
      ).not.toHaveBeenCalled();
    });

    it('should warn and skip when the customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);
      const { payload, signature } = sign(
        makeEvent('charge.success', baseData),
      );

      await handler.handle(payload, signature);

      expect(billingService.handleSubscriptionActivated).not.toHaveBeenCalled();
      expect(billingService.handleRenewalCharge).not.toHaveBeenCalled();
    });

    it('should log and skip when metadata is missing', async () => {
      const loggerSpy = jest.spyOn(handler['logger'], 'log');
      const { payload, signature } = sign(
        makeEvent('charge.success', { ...baseData, metadata: undefined }),
      );

      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Payment received without subscription metadata',
        ),
      );
      expect(billingService.handleSubscriptionActivated).not.toHaveBeenCalled();
    });

    it('should log and skip when customer code is missing', async () => {
      const loggerSpy = jest.spyOn(handler['logger'], 'log');
      const { payload, signature } = sign(
        makeEvent('charge.success', { ...baseData, customer: undefined }),
      );

      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Payment received without subscription metadata',
        ),
      );
      expect(billingService.handleSubscriptionActivated).not.toHaveBeenCalled();
    });

    it('should log and skip when plan code is missing', async () => {
      const loggerSpy = jest.spyOn(handler['logger'], 'log');
      const { payload, signature } = sign(
        makeEvent('charge.success', { ...baseData, plan: undefined }),
      );

      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Payment received without subscription metadata',
        ),
      );
      expect(billingService.handleSubscriptionActivated).not.toHaveBeenCalled();
    });
    describe('when the checkout replaces an existing Paystack subscription', () => {
      const upgradeData = {
        ...baseData,
        metadata: {
          customerId: 'customer-123',
          plan: CustomerPlan.STARTUP,
          replacesSubscriptionCode: 'SUB_indie_old',
        },
        plan: { plan_code: STARTUP_PLAN_CODE, name: 'Startup' },
      };

      beforeEach(() => {
        prisma.customer.findUnique.mockResolvedValue(
          createMockCustomer({
            id: 'customer-123',
            subscriptionStatus: SubscriptionStatus.ACTIVE,
            plan: CustomerPlan.INDIE,
            providerSubscriptionId: 'SUB_indie_old',
          }),
        );
        prisma.customer.updateMany.mockResolvedValue({ count: 1 });
      });

      it('should schedule cancellation of the replaced subscription and unlink it only if still stored', async () => {
        const { payload, signature } = sign(
          makeEvent('charge.success', upgradeData),
        );

        await handler.handle(payload, signature);

        expect(
          mockQueueService.schedulePaystackSubscriptionCancel,
        ).toHaveBeenCalledWith({
          customerId: 'customer-123',
          subscriptionCode: 'SUB_indie_old',
        });
        expect(prisma.customer.updateMany).toHaveBeenCalledWith({
          where: {
            id: 'customer-123',
            providerSubscriptionId: 'SUB_indie_old',
          },
          data: { providerSubscriptionId: null },
        });
        expect(billingService.handleSubscriptionActivated).toHaveBeenCalledWith(
          'customer-123',
          expect.objectContaining({ plan: CustomerPlan.STARTUP }),
        );
        expect(
          mockQueueService.schedulePaystackSubscriptionLink,
        ).toHaveBeenCalledWith(
          expect.objectContaining({ plan: CustomerPlan.STARTUP }),
        );
      });

      it('should unlink the replaced code before activating and linking the new subscription', async () => {
        const order: string[] = [];
        const record = (step: string) => () => {
          order.push(step);
          return Promise.resolve();
        };
        mockQueueService.schedulePaystackSubscriptionCancel.mockImplementation(
          record('cancel'),
        );
        prisma.customer.updateMany.mockImplementation(record('unlink'));
        billingService.handleSubscriptionActivated.mockImplementation(
          record('activate'),
        );
        mockQueueService.schedulePaystackSubscriptionLink.mockImplementation(
          record('link'),
        );

        const { payload, signature } = sign(
          makeEvent('charge.success', upgradeData),
        );

        await handler.handle(payload, signature);

        expect(order).toEqual(['cancel', 'unlink', 'activate', 'link']);
      });

      it('should not activate and should release the dedup record when scheduling the cancel fails', async () => {
        mockQueueService.schedulePaystackSubscriptionCancel.mockRejectedValue(
          new Error('redis down'),
        );

        const { payload, signature } = sign(
          makeEvent('charge.success', upgradeData),
        );

        await expect(handler.handle(payload, signature)).rejects.toThrow(
          'redis down',
        );
        expect(
          billingService.handleSubscriptionActivated,
        ).not.toHaveBeenCalled();
        expect(mockWebhookEventLog.unmarkProcessed).toHaveBeenCalled();
      });

      it('should not schedule any cancellation when no replaced code is in metadata', async () => {
        const { payload, signature } = sign(
          makeEvent('charge.success', {
            ...upgradeData,
            metadata: {
              customerId: 'customer-123',
              plan: CustomerPlan.STARTUP,
            },
          }),
        );

        await handler.handle(payload, signature);

        expect(
          mockQueueService.schedulePaystackSubscriptionCancel,
        ).not.toHaveBeenCalled();
        expect(prisma.customer.updateMany).not.toHaveBeenCalled();
      });
    });
  });

  describe('subscription.create', () => {
    const mockCustomer = createMockCustomer({
      providerCustomerId: 'CUS_abc123',
      providerSubscriptionId: null,
    });

    const baseData = {
      subscription_code: 'SUB_abc123',
      customer: { email: 'customer@example.com', customer_code: 'CUS_abc123' },
      plan: { plan_code: INDIE_PLAN_CODE, name: 'Indie' },
      next_payment_date: '2026-03-23T00:00:00.000Z',
    };

    it('should update the customer with subscription code and next billing date', async () => {
      prisma.customer.findUnique.mockResolvedValue(mockCustomer);

      const { payload, signature } = sign(
        makeEvent('subscription.create', baseData),
      );

      await handler.handle(payload, signature);

      expect(prisma.customer.findUnique).toHaveBeenCalledWith({
        where: { providerCustomerId: 'CUS_abc123' },
      });
      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: mockCustomer.id },
        data: {
          providerSubscriptionId: 'SUB_abc123',
          nextBillingDate: new Date('2026-03-23T00:00:00.000Z'),
          subscriptionEndDate: new Date('2026-03-23T00:00:00.000Z'),
        },
      });
      expect(billingService.handleSubscriptionActivated).not.toHaveBeenCalled();
    });

    it('should handle the STARTUP plan code correctly', async () => {
      prisma.customer.findUnique.mockResolvedValue(mockCustomer);

      const { payload, signature } = sign(
        makeEvent('subscription.create', {
          ...baseData,
          plan: { plan_code: STARTUP_PLAN_CODE, name: 'Startup' },
        }),
      );

      await handler.handle(payload, signature);

      expect(prisma.customer.update).toHaveBeenCalled();
    });

    it('should skip when the subscription is already linked', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          providerCustomerId: 'CUS_abc123',
          providerSubscriptionId: 'SUB_abc123',
        }),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'log');
      const { payload, signature } = sign(
        makeEvent('subscription.create', baseData),
      );

      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('Subscription already linked'),
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should warn and skip when required data is missing', async () => {
      const { payload, signature } = sign(
        makeEvent('subscription.create', {
          ...baseData,
          subscription_code: undefined,
        }),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'Missing required data in subscription.create event',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should warn and skip on an unknown plan code', async () => {
      const { payload, signature } = sign(
        makeEvent('subscription.create', {
          ...baseData,
          plan: { plan_code: 'PLN_unknown', name: 'Unknown' },
        }),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith('Unknown plan code: PLN_unknown');
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should warn and skip when the customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      const { payload, signature } = sign(
        makeEvent('subscription.create', baseData),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'Customer not found for customer code CUS_abc123',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should fall back to email and store the customer code when charge.success has not linked it yet', async () => {
      const unlinked = createMockCustomer({
        email: 'customer@example.com',
        providerCustomerId: null,
        providerSubscriptionId: null,
      });
      prisma.customer.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(unlinked);

      const { payload, signature } = sign(
        makeEvent('subscription.create', {
          ...baseData,
          customer: { ...baseData.customer, email: 'Customer@Example.com' },
        }),
      );

      await handler.handle(payload, signature);

      expect(prisma.customer.findUnique).toHaveBeenNthCalledWith(2, {
        where: { email: 'customer@example.com' },
      });
      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: unlinked.id },
        data: {
          providerSubscriptionId: 'SUB_abc123',
          nextBillingDate: new Date('2026-03-23T00:00:00.000Z'),
          subscriptionEndDate: new Date('2026-03-23T00:00:00.000Z'),
          providerCustomerId: 'CUS_abc123',
        },
      });
    });

    it('should not use the email match when that customer is already linked to another provider customer', async () => {
      prisma.customer.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(
          createMockCustomer({
            email: 'customer@example.com',
            providerCustomerId: 'polar-cus-999',
          }),
        );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      const { payload, signature } = sign(
        makeEvent('subscription.create', baseData),
      );

      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'Customer not found for customer code CUS_abc123',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should warn and skip when next_payment_date is absent', async () => {
      prisma.customer.findUnique.mockResolvedValue(mockCustomer);

      const { payload, signature } = sign(
        makeEvent('subscription.create', {
          ...baseData,
          next_payment_date: undefined,
        }),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'No next_payment_date in subscription.create event',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });
  });

  describe('subscription.disable', () => {
    it('should cancel the subscription', async () => {
      const { payload, signature } = sign(
        makeEvent('subscription.disable', { subscription_code: 'SUB_abc123' }),
      );

      await handler.handle(payload, signature);

      expect(billingService.handleSubscriptionCancelled).toHaveBeenCalledWith(
        'SUB_abc123',
      );
    });

    it('should warn and skip when subscription code is missing', async () => {
      const { payload, signature } = sign(
        makeEvent('subscription.disable', {}),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'No subscription code in subscription.disable event',
      );
      expect(billingService.handleSubscriptionCancelled).not.toHaveBeenCalled();
    });
  });

  describe('invoice.payment_failed', () => {
    const mockCustomer = createMockCustomer({
      providerSubscriptionId: 'SUB_abc123',
      email: 'customer@example.com',
      plan: CustomerPlan.INDIE,
    });

    const baseData = { subscription_code: 'SUB_abc123', amount: 4900 };

    beforeEach(() => {
      prisma.customer.findUnique.mockResolvedValue(mockCustomer);
      prisma.customer.update.mockResolvedValue(mockCustomer);
      emailService.sendPaymentFailedEmail.mockResolvedValue(undefined);
    });

    it('should mark the subscription as PAST_DUE', async () => {
      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', baseData),
      );

      await handler.handle(payload, signature);

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: mockCustomer.id },
        data: { subscriptionStatus: SubscriptionStatus.PAST_DUE },
      });
    });

    it('should send a payment failed email', async () => {
      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', baseData),
      );

      await handler.handle(payload, signature);

      expect(emailService.sendPaymentFailedEmail).toHaveBeenCalledWith({
        email: 'customer@example.com',
        name: 'customer',
        plan: CustomerPlan.INDIE,
        amount: 49,
        retryDate: null,
      });
    });

    it('should divide amount by 100 (kobo → naira)', async () => {
      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', { ...baseData, amount: 10000 }),
      );

      await handler.handle(payload, signature);

      expect(emailService.sendPaymentFailedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 100 }),
      );
    });

    it('should default amount to 0 when absent', async () => {
      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', {
          subscription_code: 'SUB_abc123',
        }),
      );

      await handler.handle(payload, signature);

      expect(emailService.sendPaymentFailedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 0 }),
      );
    });

    it('should warn and skip when subscription code is missing', async () => {
      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', {}),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'No subscription code in invoice.payment_failed event',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should warn and skip when the customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', baseData),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'warn');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'Customer not found for subscription SUB_abc123',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should handle email send errors gracefully and still return { received: true }', async () => {
      emailService.sendPaymentFailedEmail.mockRejectedValue(
        new Error('SMTP unavailable'),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'error');
      const { payload, signature } = sign(
        makeEvent('invoice.payment_failed', baseData),
      );

      const result = await handler.handle(payload, signature);

      expect(result).toEqual({ received: true });
      expect(loggerSpy).toHaveBeenCalledWith(
        'Failed to send payment failed email: SMTP unavailable',
        expect.any(Error),
      );
    });
  });

  describe('Unknown event types', () => {
    it('should log unhandled event type', async () => {
      const { payload, signature } = sign(makeEvent('some.unknown.event'));

      const loggerSpy = jest.spyOn(handler['logger'], 'log');
      await handler.handle(payload, signature);

      expect(loggerSpy).toHaveBeenCalledWith(
        'Unhandled Paystack event type: some.unknown.event',
      );
    });

    it('should return { received: true } for unknown events', async () => {
      const { payload, signature } = sign(makeEvent('some.unknown.event'));

      const result = await handler.handle(payload, signature);

      expect(result).toEqual({ received: true });
    });
  });

  describe('Error handling', () => {
    it('should rethrow errors from event handlers and log them', async () => {
      billingService.handleSubscriptionCancelled.mockRejectedValue(
        new Error('Database error'),
      );

      const { payload, signature } = sign(
        makeEvent('subscription.disable', { subscription_code: 'SUB_abc123' }),
      );

      const loggerSpy = jest.spyOn(handler['logger'], 'error');

      await expect(handler.handle(payload, signature)).rejects.toThrow(
        'Database error',
      );
      expect(loggerSpy).toHaveBeenCalledWith(
        'Error processing webhook: Database error',
        expect.any(Error),
      );
    });
  });
});
