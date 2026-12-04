import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { BillingService } from './billing.service';
import { PrismaService } from '@/prisma/prisma.service';
import { PaymentService } from '@/payment/payment.service';
import { RedisService } from '@/redis/redis.service';
import { EmailService } from '@/platform-email/email.service';
import { createMockCustomer } from '../../test/helpers/mock-factories';
import {
  createMockPrismaService,
  createMockEmailService,
  type MockedPrismaService,
  type MockedEmailService,
} from '../../test/helpers/test-utils';
import {
  CustomerPlan,
  PaymentProvider,
  SubscriptionStatus,
} from '@/generated/prisma/client';
import { PLAN_LIMITS } from '@/common/constants/plans.constants';

type MockedPaymentService = {
  createCheckoutSession: jest.Mock;
  cancelSubscription: jest.Mock;
  findLiveSubscriptionCodes: jest.Mock;
  cancelProviderSubscription: jest.Mock;
  getInvoices: jest.Mock;
  getSubscriptionStatus: jest.Mock;
};

type MockedRedisService = {
  del: jest.Mock;
  getClient: jest.Mock;
};

describe('BillingService', () => {
  let service: BillingService;
  let prisma: MockedPrismaService;
  let paymentService: MockedPaymentService;
  let redis: MockedRedisService;
  let emailService: MockedEmailService;

  const mockPaymentService: MockedPaymentService = {
    createCheckoutSession: jest.fn(),
    cancelSubscription: jest.fn(),
    findLiveSubscriptionCodes: jest.fn(),
    cancelProviderSubscription: jest.fn(),
    getInvoices: jest.fn(),
    getSubscriptionStatus: jest.fn(),
  };

  const mockRedisService: MockedRedisService = {
    del: jest.fn(),
    getClient: jest.fn(),
  };

  const mockPrismaService = createMockPrismaService();
  const mockEmailService = createMockEmailService();

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BillingService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: PaymentService, useValue: mockPaymentService },
        { provide: RedisService, useValue: mockRedisService },
        { provide: EmailService, useValue: mockEmailService },
      ],
    }).compile();

    service = module.get<BillingService>(BillingService);
    prisma = module.get(PrismaService);
    paymentService = module.get(PaymentService);
    redis = module.get(RedisService);
    emailService = module.get(EmailService);
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  describe('createUpgradeCheckout', () => {
    it('should throw NotFoundException when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.INDIE, 'NGN'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when already on the target plan', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({ plan: CustomerPlan.INDIE }),
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.INDIE, 'NGN'),
      ).rejects.toThrow('Already on this plan');
    });

    it('should throw BadRequestException when downgrading an ACTIVE subscription', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.STARTUP,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
        }),
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.INDIE, 'NGN'),
      ).rejects.toThrow('Please cancel current subscription to downgrade');
    });

    it('should use the waiting message when downgrading a CANCELLED (not yet expired) subscription', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.STARTUP,
          subscriptionStatus: SubscriptionStatus.CANCELLED,
          subscriptionEndDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        }),
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.INDIE, 'NGN'),
      ).rejects.toThrow(
        'Please wait until your current subscription expires before subscribing to a lower plan',
      );
    });

    it('should allow downgrade when subscription status is EXPIRED', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.STARTUP,
          subscriptionStatus: SubscriptionStatus.EXPIRED,
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url',
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.INDIE, 'NGN'),
      ).resolves.toBeDefined();

      expect(paymentService.createCheckoutSession).toHaveBeenCalled();
    });

    it('should allow downgrade when subscription status is PAST_DUE', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.STARTUP,
          subscriptionStatus: SubscriptionStatus.PAST_DUE,
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url',
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.INDIE, 'NGN'),
      ).resolves.toBeDefined();
    });

    it('should auto-downgrade a CANCELLED+expired subscription then create checkout', async () => {
      const expiredCustomer = createMockCustomer({
        plan: CustomerPlan.STARTUP,
        subscriptionStatus: SubscriptionStatus.CANCELLED,
        subscriptionEndDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
      });

      prisma.customer.findUnique
        .mockResolvedValueOnce(expiredCustomer)
        .mockResolvedValueOnce({
          plan: CustomerPlan.STARTUP,
          email: expiredCustomer.email,
        });

      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url',
      );

      await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.INDIE,
        'NGN',
      );

      expect(prisma.customer.findUnique).toHaveBeenCalledTimes(2);
      expect(prisma.customer.update).toHaveBeenCalled();
      expect(paymentService.createCheckoutSession).toHaveBeenCalled();
    });

    it('should return checkout URL, plan, and price', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({ plan: CustomerPlan.FREE }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url/session',
      );

      const result = await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.INDIE,
        'NGN',
      );

      expect(result).toEqual({
        checkoutUrl: 'https://checkout.url/session',
        plan: CustomerPlan.INDIE,
        price: PLAN_LIMITS[CustomerPlan.INDIE].price,
      });
    });

    it('should return null checkoutUrl for an inline Polar upgrade', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.POLAR,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          providerSubscriptionId: 'polar-sub-123',
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(null);

      const result = await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.STARTUP,
        'USD',
      );

      expect(result.checkoutUrl).toBeNull();
    });

    it('should pass providerSubscriptionId when provider is POLAR and status is ACTIVE', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.POLAR,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          providerSubscriptionId: 'polar-sub-123',
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(null);

      await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.STARTUP,
        'USD',
      );

      expect(paymentService.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerSubscriptionId: 'polar-sub-123' }),
      );
    });

    it('should pass null providerSubscriptionId when POLAR subscription is not ACTIVE', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.FREE,
          paymentProvider: PaymentProvider.POLAR,
          subscriptionStatus: SubscriptionStatus.EXPIRED,
          providerSubscriptionId: 'polar-sub-old',
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url',
      );

      await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.INDIE,
        'USD',
      );

      expect(paymentService.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerSubscriptionId: null }),
      );
    });

    it('should pass null providerSubscriptionId for a Paystack customer upgrading via NGN', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.FREE,
          paymentProvider: PaymentProvider.PAYSTACK,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          providerSubscriptionId: 'ps-sub-123',
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url',
      );

      await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.INDIE,
        'NGN',
      );

      expect(paymentService.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerSubscriptionId: null }),
      );
    });

    it.each([SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE])(
      'should pass the current Paystack subscription as replacesSubscriptionCode when %s',
      async (status) => {
        prisma.customer.findUnique.mockResolvedValue(
          createMockCustomer({
            plan: CustomerPlan.INDIE,
            paymentProvider: PaymentProvider.PAYSTACK,
            subscriptionStatus: status,
            providerSubscriptionId: 'ps-sub-indie',
          }),
        );
        paymentService.createCheckoutSession.mockResolvedValue(
          'https://checkout.url',
        );

        await service.createUpgradeCheckout(
          'user-123',
          CustomerPlan.STARTUP,
          'NGN',
        );

        expect(paymentService.createCheckoutSession).toHaveBeenCalledWith(
          expect.objectContaining({
            replacesSubscriptionCode: 'ps-sub-indie',
          }),
        );
      },
    );

    it('should not pass replacesSubscriptionCode when the Paystack subscription is CANCELLED', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.PAYSTACK,
          subscriptionStatus: SubscriptionStatus.CANCELLED,
          subscriptionEndDate: new Date(Date.now() + 86_400_000),
          providerSubscriptionId: 'ps-sub-indie',
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(
        'https://checkout.url',
      );

      await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.STARTUP,
        'NGN',
      );

      expect(paymentService.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ replacesSubscriptionCode: null }),
      );
    });

    it('should not pass replacesSubscriptionCode for a POLAR customer', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.POLAR,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          providerSubscriptionId: 'polar-sub-123',
        }),
      );
      paymentService.createCheckoutSession.mockResolvedValue(null);

      await service.createUpgradeCheckout(
        'user-123',
        CustomerPlan.STARTUP,
        'USD',
      );

      expect(paymentService.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ replacesSubscriptionCode: null }),
      );
    });

    it('should block NGN upgrade when an active Polar subscription exists', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.POLAR,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
        }),
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.STARTUP, 'NGN'),
      ).rejects.toThrow(
        'You have an active subscription on a different billing method. Please cancel it before switching.',
      );
    });

    it('should block USD upgrade when an active Paystack subscription exists', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.PAYSTACK,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
        }),
      );

      await expect(
        service.createUpgradeCheckout('user-123', CustomerPlan.STARTUP, 'USD'),
      ).rejects.toThrow(
        'You have an active subscription on a different billing method. Please cancel it before switching.',
      );
    });
  });

  describe('cancelSubscription', () => {
    it('should throw NotFoundException when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException for a FREE plan customer', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({ plan: CustomerPlan.FREE }),
      );

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        'No active subscription to cancel',
      );
    });

    it('should throw BadRequestException when no providerSubscriptionId and the provider cannot list subscriptions', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          paymentProvider: PaymentProvider.POLAR,
          providerCustomerId: 'polar-cus-1',
          providerSubscriptionId: null,
        }),
      );
      paymentService.findLiveSubscriptionCodes.mockResolvedValue(null);

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        'No subscription found',
      );
    });

    it('should throw BadRequestException when no paymentProvider', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          plan: CustomerPlan.INDIE,
          providerSubscriptionId: 'sub_123',
          paymentProvider: null,
        }),
      );

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        'No payment provider found',
      );
    });

    it('should cancel the subscription and return the effective-until date', async () => {
      const nextBillingDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const customer = createMockCustomer({
        plan: CustomerPlan.INDIE,
        providerSubscriptionId: 'sub_123',
        paymentProvider: PaymentProvider.STRIPE,
        nextBillingDate,
      });

      prisma.customer.findUnique.mockResolvedValue(customer);
      paymentService.cancelSubscription.mockResolvedValue(undefined);
      prisma.customer.update.mockResolvedValue({
        ...customer,
        subscriptionStatus: SubscriptionStatus.CANCELLED,
        subscriptionEndDate: nextBillingDate,
      });

      const result = await service.cancelSubscription('user-123');

      expect(paymentService.cancelSubscription).toHaveBeenCalledWith('sub_123');
      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: customer.id },
        data: {
          subscriptionStatus: SubscriptionStatus.CANCELLED,
          previousPlan: CustomerPlan.INDIE,
          downgradedAt: expect.any(Date),
          nextBillingDate: null,
          subscriptionEndDate: nextBillingDate,
        },
      });
      expect(result).toEqual({
        message: 'Subscription cancelled successfully',
        effectiveUntil: nextBillingDate,
      });
    });
  });

  describe('cancelSubscription (Paystack live subscription lookup)', () => {
    const nextBillingDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const paystackCustomer = createMockCustomer({
      plan: CustomerPlan.STARTUP,
      paymentProvider: PaymentProvider.PAYSTACK,
      providerCustomerId: 'CUS_abc',
      providerSubscriptionId: 'SUB_stale',
      subscriptionStatus: SubscriptionStatus.ACTIVE,
      nextBillingDate,
    });

    beforeEach(() => {
      prisma.customer.findUnique.mockResolvedValue(paystackCustomer);
      prisma.customer.update.mockResolvedValue({
        ...paystackCustomer,
        subscriptionStatus: SubscriptionStatus.CANCELLED,
        subscriptionEndDate: nextBillingDate,
      });
    });

    it('should reject a second cancel without touching the provider or the end date', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        ...paystackCustomer,
        subscriptionStatus: SubscriptionStatus.CANCELLED,
        nextBillingDate: null,
        subscriptionEndDate: nextBillingDate,
      });

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        'Subscription is already cancelled',
      );
      expect(paymentService.findLiveSubscriptionCodes).not.toHaveBeenCalled();
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should keep the existing end date when nextBillingDate was never set', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        ...paystackCustomer,
        nextBillingDate: null,
        subscriptionEndDate: nextBillingDate,
      });
      paymentService.findLiveSubscriptionCodes.mockResolvedValue(['SUB_a']);

      await service.cancelSubscription('user-123');

      expect(prisma.customer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            subscriptionEndDate: nextBillingDate,
          }),
        }),
      );
    });

    it('should disable every live subscription Paystack reports, not the stored code', async () => {
      paymentService.findLiveSubscriptionCodes.mockResolvedValue([
        'SUB_live_startup',
        'SUB_orphan_indie',
      ]);

      await service.cancelSubscription('user-123');

      expect(paymentService.findLiveSubscriptionCodes).toHaveBeenCalledWith(
        PaymentProvider.PAYSTACK,
        'CUS_abc',
      );
      expect(paymentService.cancelProviderSubscription).toHaveBeenCalledTimes(
        2,
      );
      expect(paymentService.cancelProviderSubscription).toHaveBeenCalledWith(
        PaymentProvider.PAYSTACK,
        'SUB_live_startup',
      );
      expect(paymentService.cancelProviderSubscription).toHaveBeenCalledWith(
        PaymentProvider.PAYSTACK,
        'SUB_orphan_indie',
      );
      expect(paymentService.cancelSubscription).not.toHaveBeenCalled();
      expect(prisma.customer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            subscriptionStatus: SubscriptionStatus.CANCELLED,
          }),
        }),
      );
    });

    it('should cancel even when no subscription code was ever stored', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        ...paystackCustomer,
        providerSubscriptionId: null,
      });
      paymentService.findLiveSubscriptionCodes.mockResolvedValue([
        'SUB_live_startup',
      ]);

      await service.cancelSubscription('user-123');

      expect(paymentService.cancelProviderSubscription).toHaveBeenCalledWith(
        PaymentProvider.PAYSTACK,
        'SUB_live_startup',
      );
    });

    it('should mark cancelled locally when Paystack reports no live subscription', async () => {
      paymentService.findLiveSubscriptionCodes.mockResolvedValue([]);

      const result = await service.cancelSubscription('user-123');

      expect(paymentService.cancelProviderSubscription).not.toHaveBeenCalled();
      expect(paymentService.cancelSubscription).not.toHaveBeenCalled();
      expect(prisma.customer.update).toHaveBeenCalled();
      expect(result.effectiveUntil).toEqual(nextBillingDate);
    });

    it('should not mark cancelled when the Paystack lookup fails', async () => {
      paymentService.findLiveSubscriptionCodes.mockRejectedValue(
        new Error('Failed to look up subscriptions with payment provider'),
      );

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        'Failed to look up subscriptions with payment provider',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should not mark cancelled when disabling one of the subscriptions fails', async () => {
      paymentService.findLiveSubscriptionCodes.mockResolvedValue([
        'SUB_a',
        'SUB_b',
      ]);
      paymentService.cancelProviderSubscription
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Failed to cancel subscription'));

      await expect(service.cancelSubscription('user-123')).rejects.toThrow(
        'Failed to cancel subscription',
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });
  });

  describe('getSubscriptionDetails', () => {
    it('should throw NotFoundException when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(service.getSubscriptionDetails('user-123')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should return subscription details', async () => {
      const customer = createMockCustomer({
        plan: CustomerPlan.INDIE,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        nextBillingDate: new Date('2026-03-23'),
        paymentProvider: PaymentProvider.STRIPE,
        monthlyLimit: PLAN_LIMITS[CustomerPlan.INDIE].monthlyLimit,
      });

      prisma.customer.findUnique.mockResolvedValue(customer);

      const result = await service.getSubscriptionDetails('user-123');

      expect(result).toEqual({
        plan: CustomerPlan.INDIE,
        status: SubscriptionStatus.ACTIVE,
        nextBillingDate: new Date('2026-03-23'),
        subscriptionEndDate: null,
        paymentProvider: PaymentProvider.STRIPE,
        monthlyLimit: PLAN_LIMITS[CustomerPlan.INDIE].monthlyLimit,
      });
    });
  });

  describe('getInvoices', () => {
    it('should throw NotFoundException when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(service.getInvoices('user-123')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should return empty invoices when no provider is linked', async () => {
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({ providerCustomerId: null, paymentProvider: null }),
      );

      const result = await service.getInvoices('user-123');

      expect(result).toEqual({ invoices: [] });
      expect(paymentService.getInvoices).not.toHaveBeenCalled();
    });

    it('should delegate to paymentService and return invoices', async () => {
      const mockInvoices = [{ id: 'in_1', amount: 2900 }];
      prisma.customer.findUnique.mockResolvedValue(
        createMockCustomer({
          providerCustomerId: 'cus_123',
          paymentProvider: PaymentProvider.STRIPE,
        }),
      );
      paymentService.getInvoices.mockResolvedValue(mockInvoices);

      const result = await service.getInvoices('user-123');

      expect(paymentService.getInvoices).toHaveBeenCalledWith(
        'cus_123',
        PaymentProvider.STRIPE,
      );
      expect(result).toEqual({ invoices: mockInvoices });
    });
  });

  describe('handleSubscriptionActivated', () => {
    const subscriptionData = {
      providerSubscriptionId: 'sub_123',
      providerCustomerId: 'cus_123',
      plan: CustomerPlan.INDIE,
      paymentProvider: PaymentProvider.STRIPE,
      nextBillingDate: new Date('2026-03-23'),
    };

    it('should throw NotFoundException when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(
        service.handleSubscriptionActivated('customer-123', subscriptionData),
      ).rejects.toThrow(NotFoundException);
    });

    it('should update the customer with plan, limits, and ACTIVE status', async () => {
      const customer = createMockCustomer({ userId: 'user-123' });
      prisma.customer.findUnique.mockResolvedValue(customer);

      await service.handleSubscriptionActivated(
        'customer-123',
        subscriptionData,
      );

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: expect.objectContaining({
          plan: CustomerPlan.INDIE,
          monthlyLimit: PLAN_LIMITS[CustomerPlan.INDIE].monthlyLimit,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          paymentProvider: PaymentProvider.STRIPE,
          providerCustomerId: 'cus_123',
          providerSubscriptionId: 'sub_123',
          nextBillingDate: new Date('2026-03-23'),
          lastPaymentDate: expect.any(Date),
        }),
      });
    });

    it('should use nextBillingDate as usageResetAt when provided', async () => {
      prisma.customer.findUnique.mockResolvedValue(createMockCustomer());

      await service.handleSubscriptionActivated(
        'customer-123',
        subscriptionData,
      );

      expect(prisma.customer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            usageResetAt: new Date('2026-03-23'),
          }),
        }),
      );
    });

    describe('when nextBillingDate is null', () => {
      afterEach(() => jest.useRealTimers());

      it.each([
        ['2026-11-04T09:00:41.000Z', '2026-12-04T09:00:41.000Z'],
        ['2026-01-31T12:00:00.000Z', '2026-02-28T12:00:00.000Z'],
      ])(
        'sets usageResetAt one calendar month after %s',
        async (now, expected) => {
          jest.useFakeTimers({
            now: new Date(now),
            doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
          });
          prisma.customer.findUnique.mockResolvedValue(createMockCustomer());

          await service.handleSubscriptionActivated('customer-123', {
            ...subscriptionData,
            nextBillingDate: null,
          });

          const updateCall = prisma.customer.update.mock.calls[0][0];
          expect(updateCall.data.usageResetAt.toISOString()).toBe(expected);
        },
      );
    });

    it('should invalidate the Redis user cache', async () => {
      const customer = createMockCustomer({ userId: 'user-abc' });
      prisma.customer.findUnique.mockResolvedValue(customer);

      await service.handleSubscriptionActivated(
        'customer-123',
        subscriptionData,
      );

      expect(redis.del).toHaveBeenCalledWith('user:user-abc');
    });
  });

  describe('handleSubscriptionCancelled', () => {
    it('should warn and return without throwing when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      const loggerSpy = jest.spyOn(service['logger'], 'warn');
      await expect(
        service.handleSubscriptionCancelled('sub_unknown'),
      ).resolves.toBeUndefined();

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('sub_unknown'),
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should mark the subscription as CANCELLED', async () => {
      const customer = createMockCustomer({
        providerSubscriptionId: 'sub_123',
      });
      prisma.customer.findUnique.mockResolvedValue(customer);

      await service.handleSubscriptionCancelled('sub_123');

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: customer.id },
        data: expect.objectContaining({
          subscriptionStatus: SubscriptionStatus.CANCELLED,
        }),
      });
    });
  });

  describe('handleSubscriptionExpired', () => {
    it('should warn and return without throwing when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      const loggerSpy = jest.spyOn(service['logger'], 'warn');
      await expect(
        service.handleSubscriptionExpired('sub_unknown'),
      ).resolves.toBeUndefined();

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('sub_unknown'),
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should reset the customer to the FREE plan with EXPIRED status', async () => {
      const customer = createMockCustomer({
        plan: CustomerPlan.INDIE,
        providerSubscriptionId: 'sub_123',
      });
      prisma.customer.findUnique.mockResolvedValue(customer);

      await service.handleSubscriptionExpired('sub_123');

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: customer.id },
        data: expect.objectContaining({
          plan: CustomerPlan.FREE,
          monthlyLimit: PLAN_LIMITS[CustomerPlan.FREE].monthlyLimit,
          usageCount: 0,
          previousPlan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.EXPIRED,
          downgradedAt: expect.any(Date),
          usageResetAt: expect.any(Date),
          billingCycleStartAt: expect.any(Date),
        }),
      });
    });
  });

  describe('handleRenewalCharge', () => {
    it('should warn and return without throwing when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      const loggerSpy = jest.spyOn(service['logger'], 'warn');
      await expect(
        service.handleRenewalCharge('customer-123', new Date()),
      ).resolves.toBeNull();

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('customer-123'),
      );
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('should update billing dates, reset usage, and invalidate cache', async () => {
      const nextBillingDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const customer = createMockCustomer({ userId: 'user-abc' });
      prisma.customer.findUnique.mockResolvedValue(customer);

      await service.handleRenewalCharge(customer.id, nextBillingDate);

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: customer.id },
        data: expect.objectContaining({
          lastPaymentDate: expect.any(Date),
          nextBillingDate,
          subscriptionEndDate: nextBillingDate,
          usageResetAt: nextBillingDate,
          billingCycleStartAt: expect.any(Date),
          usageCount: 0,
        }),
      });
      expect(redis.del).toHaveBeenCalledWith('user:user-abc');
    });

    describe('when nextBillingDate is null', () => {
      afterEach(() => jest.useRealTimers());

      it.each([
        ['2026-11-04T09:00:41.000Z', '2026-12-04T09:00:41.000Z'],
        ['2026-01-31T12:00:00.000Z', '2026-02-28T12:00:00.000Z'],
        ['2028-01-31T12:00:00.000Z', '2028-02-29T12:00:00.000Z'],
        ['2026-08-31T23:30:00.000Z', '2026-09-30T23:30:00.000Z'],
      ])(
        'sets the next cycle one calendar month after %s',
        async (now, expected) => {
          jest.useFakeTimers({
            now: new Date(now),
            doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
          });
          const customer = createMockCustomer({ userId: 'user-abc' });
          prisma.customer.findUnique.mockResolvedValue(customer);

          const result = await service.handleRenewalCharge(customer.id, null);

          const { data } = prisma.customer.update.mock.calls[0][0];
          expect(data.nextBillingDate.toISOString()).toBe(expected);
          expect(data.subscriptionEndDate.toISOString()).toBe(expected);
          expect(data.usageResetAt.toISOString()).toBe(expected);
          expect(data.billingCycleStartAt.toISOString()).toBe(now);
          expect(result?.usageResetAt.toISOString()).toBe(expected);
        },
      );
    });
  });

  describe('markPastDue', () => {
    it('sets PAST_DUE and only stamps pastDueSince when it is not already set', async () => {
      await service.markPastDue('customer-1', 'hash_abc');

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-1' },
        data: { subscriptionStatus: SubscriptionStatus.PAST_DUE },
      });
      expect(prisma.customer.updateMany).toHaveBeenCalledWith({
        where: { id: 'customer-1', pastDueSince: null },
        data: { pastDueSince: expect.any(Date) },
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(redis.del).toHaveBeenCalledWith('apikey:hash_abc');
    });
  });

  describe('restoreActiveStatus', () => {
    it('sets ACTIVE, clears pastDueSince and updates the period end', async () => {
      const periodEnd = new Date('2027-01-01');
      prisma.customer.update.mockResolvedValue({
        userId: 'user-1',
        apiKeyHash: 'hash_abc',
      });

      await service.restoreActiveStatus('customer-1', periodEnd);

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-1' },
        data: {
          subscriptionStatus: SubscriptionStatus.ACTIVE,
          pastDueSince: null,
          nextBillingDate: periodEnd,
          subscriptionEndDate: periodEnd,
        },
        select: { userId: true, apiKeyHash: true },
      });
      expect(redis.del).toHaveBeenCalledWith('user:user-1');
      expect(redis.del).toHaveBeenCalledWith('apikey:hash_abc');
    });

    it('leaves the billing dates alone when the period end is missing', async () => {
      prisma.customer.update.mockResolvedValue({
        userId: 'user-1',
        apiKeyHash: null,
      });

      await service.restoreActiveStatus('customer-1', null);

      expect(prisma.customer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            subscriptionStatus: SubscriptionStatus.ACTIVE,
            pastDueSince: null,
          },
        }),
      );
      expect(redis.del).toHaveBeenCalledTimes(1);
    });
  });

  describe('resolveProviderCycle', () => {
    it.each(['past_due', 'attention'])(
      'returns PAST_DUE when the provider status is %s',
      async (status) => {
        paymentService.getSubscriptionStatus.mockResolvedValue({
          status,
          isActive: false,
          currentPeriodEnd: null,
        });

        const result = await service.resolveProviderCycle('sub_1', 'PAYSTACK');

        expect(result).toEqual({ action: 'PAST_DUE' });
      },
    );

    it('returns RENEWED when active with a future period end', async () => {
      const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      paymentService.getSubscriptionStatus.mockResolvedValue({
        status: 'active',
        isActive: true,
        currentPeriodEnd: periodEnd,
      });

      const result = await service.resolveProviderCycle('sub_1', 'POLAR');

      expect(result).toEqual({ action: 'RENEWED', periodEnd });
    });

    it('returns ACTIVE when active but the period end is not in the future', async () => {
      paymentService.getSubscriptionStatus.mockResolvedValue({
        status: 'active',
        isActive: true,
        currentPeriodEnd: new Date(Date.now() - 24 * 60 * 60 * 1000),
      });

      const result = await service.resolveProviderCycle('sub_1', 'PAYSTACK');

      expect(result).toEqual({ action: 'ACTIVE' });
    });

    it('returns ACTIVE when active with a null period end', async () => {
      paymentService.getSubscriptionStatus.mockResolvedValue({
        status: 'active',
        isActive: true,
        currentPeriodEnd: null,
      });

      const result = await service.resolveProviderCycle('sub_1', 'PAYSTACK');

      expect(result).toEqual({ action: 'ACTIVE' });
    });

    it('returns LAPSED when the provider reports not active', async () => {
      paymentService.getSubscriptionStatus.mockResolvedValue({
        status: 'cancelled',
        isActive: false,
        currentPeriodEnd: null,
      });

      const result = await service.resolveProviderCycle('sub_1', 'POLAR');

      expect(result).toEqual({ action: 'LAPSED' });
    });

    it('returns UNKNOWN when the subscription cannot be read (null)', async () => {
      paymentService.getSubscriptionStatus.mockResolvedValue(null);

      const result = await service.resolveProviderCycle('sub_1', 'POLAR');

      expect(result).toEqual({ action: 'UNKNOWN' });
    });

    it('returns UNKNOWN when the provider lookup throws', async () => {
      paymentService.getSubscriptionStatus.mockRejectedValue(
        new Error('provider not implemented'),
      );

      const result = await service.resolveProviderCycle('sub_1', 'STRIPE');

      expect(result).toEqual({ action: 'UNKNOWN' });
    });
  });

  describe('downgradeToFreePlan', () => {
    it('should throw when customer is not found', async () => {
      prisma.customer.findUnique.mockResolvedValue(null);

      await expect(
        service.downgradeToFreePlan('customer-123', 'SUBSCRIPTION_EXPIRED'),
      ).rejects.toThrow('Customer not found');
    });

    it('should update to FREE plan, reset usage, and set EXPIRED status', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        plan: CustomerPlan.INDIE,
        email: 'customer@example.com',
        user: { name: 'Ada' },
      });

      await service.downgradeToFreePlan('customer-123', 'SUBSCRIPTION_EXPIRED');

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: expect.objectContaining({
          plan: CustomerPlan.FREE,
          monthlyLimit: PLAN_LIMITS[CustomerPlan.FREE].monthlyLimit,
          usageCount: 0,
          previousPlan: CustomerPlan.INDIE,
          subscriptionStatus: SubscriptionStatus.EXPIRED,
          downgradedAt: expect.any(Date),
          usageResetAt: expect.any(Date),
          billingCycleStartAt: expect.any(Date),
        }),
      });
    });

    it('should send a downgrade email to the customer', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        plan: CustomerPlan.STARTUP,
        email: 'customer@example.com',
        user: { name: 'Ada' },
      });

      await service.downgradeToFreePlan('customer-123', 'PAYMENT_FAILED');

      expect(emailService.sendPlanDowngradedEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'customer@example.com',
          name: 'Ada',
          previousPlan: CustomerPlan.STARTUP,
          reason: 'PAYMENT_FAILED',
          resetDate: expect.any(Date),
        }),
      );
    });

    it('should not fail the downgrade if the email cannot be queued', async () => {
      prisma.customer.findUnique.mockResolvedValue({
        plan: CustomerPlan.INDIE,
        email: 'customer@example.com',
        user: { name: 'Ada' },
      });
      emailService.sendPlanDowngradedEmail.mockRejectedValueOnce(
        new Error('queue down'),
      );

      await expect(
        service.downgradeToFreePlan('customer-123', 'SUBSCRIPTION_EXPIRED'),
      ).resolves.toMatchObject({
        billingCycleStartAt: expect.any(Date),
        usageResetAt: expect.any(Date),
      });

      expect(prisma.customer.update).toHaveBeenCalled();
    });
  });

  describe('resetMonthlyUsage', () => {
    it('should reset usageCount to 0 and set usageResetAt 30 days from now', async () => {
      const before = Date.now();

      await service.resetMonthlyUsage('customer-123');

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: expect.objectContaining({
          usageCount: 0,
          usageResetAt: expect.any(Date),
          billingCycleStartAt: expect.any(Date),
        }),
      });

      const updateCall = prisma.customer.update.mock.calls[0][0];
      const resetAt: Date = updateCall.data.usageResetAt;
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;

      expect(resetAt.getTime()).toBeGreaterThanOrEqual(
        before + thirtyDays - 1000,
      );
      expect(resetAt.getTime()).toBeLessThanOrEqual(
        Date.now() + thirtyDays + 1000,
      );
    });
  });

  describe('incrementUsage', () => {
    it('should increment the usageCount by 1', async () => {
      await service.incrementUsage('customer-123');

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: { usageCount: { increment: 1 } },
      });
    });
  });

  describe('consumeQuota', () => {
    const customer = {
      id: 'customer-123',
      usageCount: 5,
      billingCycleStartAt: new Date('2026-05-01T00:00:00Z'),
      usageResetAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    };

    const mockEval = (value: number) => {
      const evalFn = jest.fn().mockResolvedValue(value);
      redis.getClient.mockReturnValue({ eval: evalFn });
      return evalFn;
    };

    it('keys the counter by customer id and billing cycle start', async () => {
      const evalFn = mockEval(6);

      await service.consumeQuota(customer, 100);

      const expectedKey = `usage:customer-123:${customer.billingCycleStartAt.getTime()}`;
      expect(evalFn).toHaveBeenCalledWith(
        expect.any(String),
        1,
        expectedKey,
        '5',
        '100',
        expect.any(String),
      );
    });

    it('allows and returns the new usage when under the limit', async () => {
      mockEval(6);

      const result = await service.consumeQuota(customer, 100);

      expect(result).toEqual({ allowed: true, usage: 6 });
    });

    it('rejects without incrementing when the script returns -1', async () => {
      mockEval(-1);

      const result = await service.consumeQuota(customer, 100);

      expect(result).toEqual({ allowed: false, usage: 5 });
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('flushes to the DB every Nth increment', async () => {
      mockEval(10);
      prisma.customer.update.mockResolvedValue({} as any);

      await service.consumeQuota(customer, 100);

      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: { usageCount: 10 },
      });
    });

    it('does not flush on a non-Nth increment', async () => {
      mockEval(7);

      await service.consumeQuota(customer, 100);

      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('fails open to a DB increment when Redis errors', async () => {
      redis.getClient.mockReturnValue({
        eval: jest.fn().mockRejectedValue(new Error('redis down')),
      });
      prisma.customer.update.mockResolvedValue({} as any);

      const result = await service.consumeQuota(customer, 100);

      expect(result).toEqual({ allowed: true, usage: 6 });
      expect(prisma.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: { usageCount: { increment: 1 } },
      });
    });

    it('fails closed when Redis errors and the snapshot is already at the limit', async () => {
      redis.getClient.mockReturnValue({
        eval: jest.fn().mockRejectedValue(new Error('redis down')),
      });

      const result = await service.consumeQuota(
        { ...customer, usageCount: 100 },
        100,
      );

      expect(result).toEqual({ allowed: false, usage: 100 });
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });
  });
});
