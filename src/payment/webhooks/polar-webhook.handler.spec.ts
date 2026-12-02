import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { validateEvent } from '@polar-sh/sdk/webhooks';
import { PolarWebhookHandler } from './polar-webhook.handler';
import { BillingService } from '@/billing/billing.service';
import { PrismaService } from '@/prisma/prisma.service';
import { PaymentWebhookEventService } from '../payment-webhook-event.service';
import { createMockCustomer } from '../../../test/helpers/mock-factories';
import {
  createMockPrismaService,
  type MockedPrismaService,
} from '../../../test/helpers/test-utils';
import { CustomerPlan, SubscriptionStatus } from '@/generated/prisma/client';

jest.mock('@polar-sh/sdk/webhooks', () => ({
  validateEvent: jest.fn(),
}));

const INDIE_PRODUCT = 'prod_indie';
const DAY = 24 * 60 * 60 * 1000;

describe('PolarWebhookHandler', () => {
  let handler: PolarWebhookHandler;
  let prisma: MockedPrismaService;

  const mockBillingService = {
    handleSubscriptionActivated: jest.fn(),
    handleRenewalCharge: jest.fn(),
    restoreActiveStatus: jest.fn(),
    handleSubscriptionCancelled: jest.fn(),
    handleSubscriptionExpired: jest.fn(),
    markPastDue: jest.fn(),
  };

  const mockWebhookEventLog = {
    markProcessed: jest.fn(),
    unmarkProcessed: jest.fn(),
  };

  const mockConfigService = {
    getOrThrow: jest.fn(() => 'whsec_test'),
    get: jest.fn((key: string) =>
      key === 'POLAR_INDIE_PRODUCT_ID' ? INDIE_PRODUCT : 'prod_startup',
    ),
  };

  const mockPrismaService = createMockPrismaService();

  const sendUpdated = (data: Record<string, unknown>) => {
    (validateEvent as jest.Mock).mockReturnValue({
      type: 'subscription.updated',
      data: {
        id: 'sub_1',
        status: 'active',
        cancelAtPeriodEnd: false,
        productId: INDIE_PRODUCT,
        customerId: 'polar_cus_1',
        ...data,
      },
    });
    return handler.handle(Buffer.from('{}'), { 'webhook-id': 'evt_1' });
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PolarWebhookHandler,
        { provide: BillingService, useValue: mockBillingService },
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: PaymentWebhookEventService, useValue: mockWebhookEventLog },
      ],
    }).compile();

    handler = module.get(PolarWebhookHandler);
    prisma = module.get(PrismaService);
    mockWebhookEventLog.markProcessed.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('subscription.updated', () => {
    const nextBillingDate = new Date(Date.now() + 10 * DAY);

    it('applies a renewal when the period end advanced', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          nextBillingDate,
        }),
      );
      const newPeriodEnd = new Date(nextBillingDate.getTime() + 30 * DAY);

      await sendUpdated({ currentPeriodEnd: newPeriodEnd });

      expect(mockBillingService.handleRenewalCharge).toHaveBeenCalledWith(
        'customer-123',
        newPeriodEnd,
      );
      expect(mockBillingService.restoreActiveStatus).not.toHaveBeenCalled();
    });

    it('does not reset quota when the period end is unchanged', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          nextBillingDate,
        }),
      );

      await sendUpdated({ currentPeriodEnd: new Date(nextBillingDate) });

      expect(mockBillingService.handleRenewalCharge).not.toHaveBeenCalled();
      expect(mockBillingService.restoreActiveStatus).not.toHaveBeenCalled();
    });

    it('does not reset quota when the period end is missing', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          nextBillingDate,
        }),
      );

      await sendUpdated({ currentPeriodEnd: null });

      expect(mockBillingService.handleRenewalCharge).not.toHaveBeenCalled();
    });

    it('compares against usageResetAt when nextBillingDate is cleared', async () => {
      const usageResetAt = new Date(Date.now() + 5 * DAY);
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.CANCELLED,
          nextBillingDate: null,
          usageResetAt,
        }),
      );

      await sendUpdated({ currentPeriodEnd: new Date(usageResetAt) });

      expect(mockBillingService.handleRenewalCharge).not.toHaveBeenCalled();
      expect(mockBillingService.restoreActiveStatus).toHaveBeenCalledWith(
        'customer-123',
        usageResetAt,
      );
    });

    it.each([SubscriptionStatus.CANCELLED, SubscriptionStatus.PAST_DUE])(
      'restores ACTIVE for a %s customer',
      async (status) => {
        prisma.customer.findUnique.mockResolvedValue(
          createMockCustomer({
            plan: CustomerPlan.INDIE,
            subscriptionStatus: status,
            nextBillingDate,
          }),
        );

        await sendUpdated({ currentPeriodEnd: new Date(nextBillingDate) });

        expect(mockBillingService.restoreActiveStatus).toHaveBeenCalledWith(
          'customer-123',
          nextBillingDate,
        );
        expect(mockBillingService.handleRenewalCharge).not.toHaveBeenCalled();
      },
    );

    it('renews and restores ACTIVE when a past-due payment recovers into a new period', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.PAST_DUE,
          nextBillingDate,
        }),
      );
      const newPeriodEnd = new Date(nextBillingDate.getTime() + 30 * DAY);

      await sendUpdated({ currentPeriodEnd: newPeriodEnd });

      expect(mockBillingService.handleRenewalCharge).toHaveBeenCalledWith(
        'customer-123',
        newPeriodEnd,
      );
      expect(mockBillingService.restoreActiveStatus).toHaveBeenCalledWith(
        'customer-123',
        newPeriodEnd,
      );
    });
  });
});
