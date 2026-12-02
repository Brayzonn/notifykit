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
