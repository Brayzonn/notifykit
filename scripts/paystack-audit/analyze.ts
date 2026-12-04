import {
  CustomerPlan,
  PaymentProvider,
  SubscriptionStatus,
} from '../../src/generated/prisma/enums';

export const LIVE_STATUSES = new Set(['active', 'attention']);

export type FindingType =
  | 'MULTIPLE_LIVE_SUBSCRIPTIONS'
  | 'CHARGING_WITHOUT_ACCESS'
  | 'LIVE_SUBSCRIPTION_NOT_LINKED'
  | 'PLAN_MISMATCH'
  | 'PAID_WITHOUT_LIVE_SUBSCRIPTION'
  | 'UNKNOWN_CUSTOMER';

export type Severity = 'HIGH' | 'MEDIUM';

const SEVERITY: Record<FindingType, Severity> = {
  MULTIPLE_LIVE_SUBSCRIPTIONS: 'HIGH',
  CHARGING_WITHOUT_ACCESS: 'HIGH',
  UNKNOWN_CUSTOMER: 'HIGH',
  LIVE_SUBSCRIPTION_NOT_LINKED: 'MEDIUM',
  PLAN_MISMATCH: 'MEDIUM',
  PAID_WITHOUT_LIVE_SUBSCRIPTION: 'MEDIUM',
};

export interface PaystackSubscription {
  subscription_code: string;
  status: string;
  next_payment_date: string | null;
  createdAt?: string;
  plan?: { plan_code?: string };
  customer?: { customer_code?: string; email?: string };
}

export interface AuditCustomer {
  id: string;
  email: string;
  plan: CustomerPlan;
  subscriptionStatus: SubscriptionStatus | null;
  paymentProvider: PaymentProvider | null;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
}

export interface LiveSub {
  code: string;
  status: string;
  plan: CustomerPlan;
  nextPaymentDate: string | null;
  createdAt: string | null;
}

export interface Finding {
  type: FindingType;
  severity: Severity;
  customerCode: string | null;
  customerId: string | null;
  email: string | null;
  db: {
    plan: CustomerPlan;
    status: SubscriptionStatus | null;
    storedSubscriptionCode: string | null;
  } | null;
  liveSubscriptions: LiveSub[];
  detail: string;
}

export type LiveByCustomer = Map<
  string,
  { email: string | null; subs: LiveSub[] }
>;

export function groupLiveSubscriptions(
  subscriptions: PaystackSubscription[],
  planByCode: Map<string, CustomerPlan>,
): LiveByCustomer {
  const liveByCustomer: LiveByCustomer = new Map();

  for (const s of subscriptions) {
    const plan = planByCode.get(s.plan?.plan_code ?? '');
    const customerCode = s.customer?.customer_code;
    if (!plan || !customerCode || !LIVE_STATUSES.has(s.status)) continue;

    const entry = liveByCustomer.get(customerCode) ?? {
      email: s.customer?.email?.toLowerCase() ?? null,
      subs: [],
    };
    entry.subs.push({
      code: s.subscription_code,
      status: s.status,
      plan,
      nextPaymentDate: s.next_payment_date,
      createdAt: s.createdAt ?? null,
    });
    liveByCustomer.set(customerCode, entry);
  }

  return liveByCustomer;
}

const dbSnapshot = (c: AuditCustomer) => ({
  plan: c.plan,
  status: c.subscriptionStatus,
  storedSubscriptionCode: c.providerSubscriptionId,
});

export function analyze(
  liveByCustomer: LiveByCustomer,
  customers: AuditCustomer[],
): Finding[] {
  const byCode = new Map(
    customers
      .filter((c) => c.providerCustomerId)
      .map((c) => [c.providerCustomerId!, c]),
  );
  const byEmail = new Map(customers.map((c) => [c.email.toLowerCase(), c]));

  const findings: Finding[] = [];
  const add = (type: FindingType, f: Omit<Finding, 'type' | 'severity'>) =>
    findings.push({ type, severity: SEVERITY[type], ...f });

  const seenCustomerIds = new Set<string>();

  for (const [customerCode, { email, subs }] of liveByCustomer) {
    const customer =
      byCode.get(customerCode) ?? (email ? byEmail.get(email) : undefined);

    const base = {
      customerCode,
      customerId: customer?.id ?? null,
      email: customer?.email ?? email,
      db: customer ? dbSnapshot(customer) : null,
      liveSubscriptions: subs,
    };

    if (!customer) {
      add('UNKNOWN_CUSTOMER', {
        ...base,
        detail: `${subs.length} live subscription(s) on a Paystack customer with no matching NotifyKit customer`,
      });
      continue;
    }
    seenCustomerIds.add(customer.id);

    if (subs.length > 1) {
      add('MULTIPLE_LIVE_SUBSCRIPTIONS', {
        ...base,
        detail: `${subs.length} live subscriptions; customer is likely being billed for each`,
      });
    }

    const hasAccess =
      customer.plan !== CustomerPlan.FREE &&
      (customer.subscriptionStatus === SubscriptionStatus.ACTIVE ||
        customer.subscriptionStatus === SubscriptionStatus.PAST_DUE);

    if (!hasAccess) {
      add('CHARGING_WITHOUT_ACCESS', {
        ...base,
        detail: `Paystack will keep charging but DB has plan=${customer.plan} status=${customer.subscriptionStatus}`,
      });
      continue;
    }

    if (!subs.some((s) => s.code === customer.providerSubscriptionId)) {
      add('LIVE_SUBSCRIPTION_NOT_LINKED', {
        ...base,
        detail: customer.providerSubscriptionId
          ? `Stored code ${customer.providerSubscriptionId} is not live; live: ${subs.map((s) => s.code).join(', ')}`
          : `No code stored; live: ${subs.map((s) => s.code).join(', ')}`,
      });
    }

    if (!subs.some((s) => s.plan === customer.plan)) {
      add('PLAN_MISMATCH', {
        ...base,
        detail: `DB plan ${customer.plan} but live plan(s): ${subs.map((s) => s.plan).join(', ')}`,
      });
    }
  }

  for (const customer of customers) {
    if (seenCustomerIds.has(customer.id)) continue;
    if (customer.paymentProvider !== PaymentProvider.PAYSTACK) continue;
    if (customer.plan === CustomerPlan.FREE) continue;
    if (customer.subscriptionStatus !== SubscriptionStatus.ACTIVE) continue;

    add('PAID_WITHOUT_LIVE_SUBSCRIPTION', {
      customerCode: customer.providerCustomerId,
      customerId: customer.id,
      email: customer.email,
      db: dbSnapshot(customer),
      liveSubscriptions: [],
      detail: 'DB says ACTIVE paid plan but Paystack has no live subscription',
    });
  }

  return findings.sort((a, b) =>
    a.severity === b.severity
      ? a.type.localeCompare(b.type)
      : a.severity === 'HIGH'
        ? -1
        : 1,
  );
}
