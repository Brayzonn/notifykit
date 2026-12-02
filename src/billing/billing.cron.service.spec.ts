import { Test, TestingModule } from '@nestjs/testing';
import { BillingCronService } from './billing.cron.service';
import { BillingService } from './billing.service';
import { PrismaService } from '@/prisma/prisma.service';
import { CustomerPlan, SubscriptionStatus } from '@/generated/prisma/client';

describe('BillingCronService', () => {
  let service: BillingCronService;

  const mockBillingService = {
    downgradeToFreePlan: jest.fn(),
    resolveProviderCycle: jest.fn(),
    handleRenewalCharge: jest.fn(),
    markPastDue: jest.fn(),
  };

  const mockPrismaService = { customer: { findMany: jest.fn() } };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BillingCronService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: BillingService, useValue: mockBillingService },
      ],
    }).compile();

    service = module.get(BillingCronService);
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  describe('downgradeStalePastDueSubscriptions', () => {
    it('selects PAST_DUE customers by pastDueSince older than 7 days', async () => {
      mockPrismaService.customer.findMany.mockResolvedValue([
        { id: 'c1', email: 'a@example.com' },
      ]);
      const before = Date.now();

      await service.downgradeStalePastDueSubscriptions();

      const { where } = mockPrismaService.customer.findMany.mock.calls[0][0];
      expect(where.subscriptionStatus).toBe(SubscriptionStatus.PAST_DUE);
      expect(where.lastPaymentDate).toBeUndefined();
      const cutoff = where.pastDueSince.lt as Date;
      const sevenDays = 7 * 24 * 60 * 60 * 1000;
      expect(Math.abs(before - sevenDays - cutoff.getTime())).toBeLessThan(
        60 * 60 * 1000 + 5000,
      );
      expect(mockBillingService.downgradeToFreePlan).toHaveBeenCalledWith(
        'c1',
        'PAYMENT_FAILED',
      );
    });
  });

  describe('reconcileStaleActiveSubscriptions', () => {
    it('marks the customer past due when the provider reports a failed payment', async () => {
      mockPrismaService.customer.findMany.mockResolvedValue([
        {
          id: 'c1',
          email: 'a@example.com',
          providerSubscriptionId: 'SUB_1',
          paymentProvider: 'PAYSTACK',
        },
      ]);
      mockBillingService.resolveProviderCycle.mockResolvedValue({
        action: 'PAST_DUE',
      });

      await service.reconcileStaleActiveSubscriptions();

      expect(mockBillingService.markPastDue).toHaveBeenCalledWith('c1');
      expect(mockBillingService.handleRenewalCharge).not.toHaveBeenCalled();
    });
  });

  describe('downgradeExpiredCancelledSubscriptions', () => {
    it('queries paid CANCELLED customers whose end date passed or is missing', async () => {
      mockPrismaService.customer.findMany.mockResolvedValue([]);

      await service.downgradeExpiredCancelledSubscriptions();

      const { where } = mockPrismaService.customer.findMany.mock.calls[0][0];
      expect(where.plan).toEqual({ not: CustomerPlan.FREE });
      expect(where.subscriptionStatus).toBe(SubscriptionStatus.CANCELLED);
      expect(where.OR).toEqual([
        { subscriptionEndDate: { lt: expect.any(Date) } },
        { subscriptionEndDate: null, usageResetAt: { lt: expect.any(Date) } },
      ]);
      expect(mockBillingService.downgradeToFreePlan).not.toHaveBeenCalled();
    });

    it('downgrades each expired customer and continues past failures', async () => {
      mockPrismaService.customer.findMany.mockResolvedValue([
        { id: 'c1', email: 'a@example.com' },
        { id: 'c2', email: 'b@example.com' },
      ]);
      mockBillingService.downgradeToFreePlan
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({});

      await service.downgradeExpiredCancelledSubscriptions();

      expect(mockBillingService.downgradeToFreePlan).toHaveBeenCalledTimes(2);
      expect(mockBillingService.downgradeToFreePlan).toHaveBeenNthCalledWith(
        1,
        'c1',
        'SUBSCRIPTION_EXPIRED',
      );
      expect(mockBillingService.downgradeToFreePlan).toHaveBeenNthCalledWith(
        2,
        'c2',
        'SUBSCRIPTION_EXPIRED',
      );
    });
  });
});
