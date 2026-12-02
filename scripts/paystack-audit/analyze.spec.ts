import {
  CustomerPlan,
  PaymentProvider,
  SubscriptionStatus,
} from '../../src/generated/prisma/enums';
import {
  AuditCustomer,
  PaystackSubscription,
  analyze,
  groupLiveSubscriptions,
} from './analyze';

const INDIE = 'PLN_indie';
const STARTUP = 'PLN_startup';
const planByCode = new Map([
  [INDIE, CustomerPlan.INDIE],
  [STARTUP, CustomerPlan.STARTUP],
]);

const sub = (
  code: string,
  customerCode: string,
  planCode: string,
  status = 'active',
  email = 'a@example.com',
): PaystackSubscription => ({
  subscription_code: code,
  status,
  next_payment_date: '2026-12-23T00:00:00.000Z',
  plan: { plan_code: planCode },
  customer: { customer_code: customerCode, email },
});

const customer = (overrides: Partial<AuditCustomer> = {}): AuditCustomer => ({
  id: 'cust-1',
  email: 'a@example.com',
  plan: CustomerPlan.STARTUP,
  subscriptionStatus: SubscriptionStatus.ACTIVE,
  paymentProvider: PaymentProvider.PAYSTACK,
  providerCustomerId: 'CUS_a',
  providerSubscriptionId: 'SUB_startup',
  ...overrides,
});

const run = (subs: PaystackSubscription[], customers: AuditCustomer[]) =>
  analyze(groupLiveSubscriptions(subs, planByCode), customers);

const types = (subs: PaystackSubscription[], customers: AuditCustomer[]) =>
  run(subs, customers).map((f) => f.type);

describe('Paystack subscription audit', () => {
  it('reports nothing for a correctly linked single subscription', () => {
    expect(types([sub('SUB_startup', 'CUS_a', STARTUP)], [customer()])).toEqual(
      [],
    );
  });

  it('ignores non-live statuses and plans from other products', () => {
    const live = groupLiveSubscriptions(
      [
        sub('SUB_1', 'CUS_a', INDIE, 'non-renewing'),
        sub('SUB_2', 'CUS_a', INDIE, 'cancelled'),
        sub('SUB_3', 'CUS_a', INDIE, 'complete'),
        sub('SUB_4', 'CUS_a', 'PLN_other_product'),
      ],
      planByCode,
    );
    expect(live.size).toBe(0);
  });

  it('flags a pre-fix upgrade that left the old INDIE subscription billing', () => {
    const findings = run(
      [
        sub('SUB_startup', 'CUS_a', STARTUP),
        sub('SUB_indie_orphan', 'CUS_a', INDIE),
      ],
      [customer()],
    );

    expect(findings.map((f) => f.type)).toEqual([
      'MULTIPLE_LIVE_SUBSCRIPTIONS',
    ]);
    expect(findings[0].severity).toBe('HIGH');
    expect(findings[0].liveSubscriptions.map((s) => s.code)).toEqual([
      'SUB_startup',
      'SUB_indie_orphan',
    ]);
  });

  it('counts a failed-charge (attention) subscription as live', () => {
    expect(
      types(
        [
          sub('SUB_startup', 'CUS_a', STARTUP),
          sub('SUB_indie', 'CUS_a', INDIE, 'attention'),
        ],
        [customer()],
      ),
    ).toEqual(['MULTIPLE_LIVE_SUBSCRIPTIONS']);
  });

  it.each([
    [CustomerPlan.FREE, SubscriptionStatus.EXPIRED],
    [CustomerPlan.INDIE, SubscriptionStatus.CANCELLED],
    [CustomerPlan.INDIE, SubscriptionStatus.EXPIRED],
  ])(
    'flags charging without access when DB has plan=%s status=%s',
    (plan, status) => {
      expect(
        types(
          [sub('SUB_indie', 'CUS_a', INDIE)],
          [
            customer({
              plan,
              subscriptionStatus: status,
              providerSubscriptionId: 'SUB_indie',
            }),
          ],
        ),
      ).toEqual(['CHARGING_WITHOUT_ACCESS']);
    },
  );

  it('flags a missing stored code', () => {
    const [f] = run(
      [sub('SUB_startup', 'CUS_a', STARTUP)],
      [customer({ providerSubscriptionId: null })],
    );
    expect(f.type).toBe('LIVE_SUBSCRIPTION_NOT_LINKED');
    expect(f.detail).toContain('No code stored');
  });

  it('flags a stale stored code', () => {
    const [f] = run(
      [sub('SUB_new', 'CUS_a', STARTUP)],
      [customer({ providerSubscriptionId: 'SUB_old_cancelled' })],
    );
    expect(f.type).toBe('LIVE_SUBSCRIPTION_NOT_LINKED');
    expect(f.detail).toContain('SUB_old_cancelled is not live');
  });

  it('flags a plan mismatch between DB and the live subscription', () => {
    expect(
      types(
        [sub('SUB_indie', 'CUS_a', INDIE)],
        [customer({ providerSubscriptionId: 'SUB_indie' })],
      ),
    ).toEqual(['PLAN_MISMATCH']);
  });

  it('matches by email when the DB never stored the Paystack customer code', () => {
    expect(
      types(
        [sub('SUB_startup', 'CUS_a', STARTUP, 'active', 'A@Example.com')],
        [customer({ providerCustomerId: null })],
      ),
    ).toEqual([]);
  });

  it('flags live subscriptions on unknown Paystack customers', () => {
    const [f] = run(
      [sub('SUB_x', 'CUS_unknown', INDIE, 'active', 'ghost@example.com')],
      [],
    );
    expect(f.type).toBe('UNKNOWN_CUSTOMER');
    expect(f.email).toBe('ghost@example.com');
  });

  it('flags an ACTIVE paid Paystack customer with no live subscription', () => {
    expect(types([], [customer()])).toEqual(['PAID_WITHOUT_LIVE_SUBSCRIPTION']);
  });

  it('does not flag cancelled, free or Polar customers without a live Paystack subscription', () => {
    expect(
      types(
        [],
        [
          customer({
            id: '1',
            subscriptionStatus: SubscriptionStatus.CANCELLED,
          }),
          customer({ id: '2', plan: CustomerPlan.FREE }),
          customer({ id: '3', paymentProvider: PaymentProvider.POLAR }),
        ],
      ),
    ).toEqual([]);
  });

  it('sorts HIGH findings before MEDIUM', () => {
    const findings = run(
      [
        sub('SUB_a1', 'CUS_a', STARTUP),
        sub('SUB_b1', 'CUS_b', INDIE, 'active', 'b@example.com'),
      ],
      [
        customer({ providerSubscriptionId: null }),
        customer({
          id: 'cust-2',
          email: 'b@example.com',
          providerCustomerId: 'CUS_b',
          plan: CustomerPlan.FREE,
          subscriptionStatus: SubscriptionStatus.EXPIRED,
        }),
      ],
    );
    expect(findings.map((f) => f.severity)).toEqual(['HIGH', 'MEDIUM']);
  });
});
