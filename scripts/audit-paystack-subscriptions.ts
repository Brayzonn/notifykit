import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  CustomerPlan,
  PaymentProvider,
  PrismaClient,
} from '../src/generated/prisma/client';
import {
  Finding,
  PaystackSubscription,
  analyze,
  groupLiveSubscriptions,
} from './paystack-audit/analyze';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const PAYSTACK_URL = 'https://api.paystack.co';
const PAGE_SIZE = 100;
const PAGE_DELAY_MS = 250;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const requireEnv = (key: string): string => {
  const value = process.env[key];
  if (!value) throw new Error(`${key} is not set`);
  return value;
};

async function fetchAllSubscriptions(
  secretKey: string,
): Promise<PaystackSubscription[]> {
  const all: PaystackSubscription[] = [];
  let page = 1;
  let pageCount = 1;

  do {
    const res = await fetch(
      `${PAYSTACK_URL}/subscription?perPage=${PAGE_SIZE}&page=${page}`,
      { headers: { Authorization: `Bearer ${secretKey}` } },
    );
    if (!res.ok) {
      throw new Error(
        `Paystack /subscription page ${page} failed: ${res.status} ${await res.text()}`,
      );
    }
    const body = (await res.json()) as {
      data?: PaystackSubscription[];
      meta?: { pageCount?: number };
    };
    all.push(...(body.data ?? []));
    pageCount = body.meta?.pageCount ?? page;
    page += 1;
    if (page <= pageCount) await sleep(PAGE_DELAY_MS);
  } while (page <= pageCount);

  return all;
}

function printReport(
  findings: Finding[],
  stats: { scanned: number; liveCustomers: number; dbCustomers: number },
) {
  console.log(
    `Scanned ${stats.scanned} Paystack subscriptions; ${stats.liveCustomers} customer(s) with live NotifyKit subscriptions; ${stats.dbCustomers} DB customer(s) checked.\n`,
  );

  if (findings.length === 0) {
    console.log('No discrepancies found.');
    return;
  }

  for (const f of findings) {
    console.log(`[${f.severity}] ${f.type}`);
    console.log(
      `  customer: ${f.email ?? '-'} (id=${f.customerId ?? '-'}, paystack=${f.customerCode ?? '-'})`,
    );
    if (f.db) {
      console.log(
        `  db:       plan=${f.db.plan} status=${f.db.status} stored=${f.db.storedSubscriptionCode ?? '-'}`,
      );
    }
    for (const s of f.liveSubscriptions) {
      console.log(
        `  live:     ${s.code} ${s.plan} ${s.status} next=${s.nextPaymentDate ?? '-'} created=${s.createdAt ?? '-'}`,
      );
    }
    console.log(`  ${f.detail}\n`);
  }

  const counts = findings.reduce<Record<string, number>>((acc, f) => {
    acc[f.type] = (acc[f.type] ?? 0) + 1;
    return acc;
  }, {});
  console.log('Summary:');
  for (const [type, n] of Object.entries(counts)) {
    console.log(`  ${type}: ${n}`);
  }
}

async function main() {
  const asJson = process.argv.includes('--json');
  const secretKey = requireEnv('PAYSTACK_SECRET_KEY');
  const planByCode = new Map<string, CustomerPlan>([
    [requireEnv('PAYSTACK_INDIE_PLAN_ID'), CustomerPlan.INDIE],
    [requireEnv('PAYSTACK_STARTUP_PLAN_ID'), CustomerPlan.STARTUP],
  ]);

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: requireEnv('DATABASE_URL') }),
  });

  try {
    const subscriptions = await fetchAllSubscriptions(secretKey);
    const liveByCustomer = groupLiveSubscriptions(subscriptions, planByCode);

    const liveEmails = [...liveByCustomer.values()]
      .map((e) => e.email)
      .filter((e): e is string => !!e);

    const customers = await prisma.customer.findMany({
      where: {
        OR: [
          { paymentProvider: PaymentProvider.PAYSTACK },
          { providerCustomerId: { in: [...liveByCustomer.keys()] } },
          { email: { in: liveEmails } },
        ],
      },
      select: {
        id: true,
        email: true,
        plan: true,
        subscriptionStatus: true,
        paymentProvider: true,
        providerCustomerId: true,
        providerSubscriptionId: true,
      },
    });

    const findings = analyze(liveByCustomer, customers);

    if (asJson) {
      console.log(JSON.stringify({ findings }, null, 2));
      return;
    }

    printReport(findings, {
      scanned: subscriptions.length,
      liveCustomers: liveByCustomer.size,
      dbCustomers: customers.length,
    });
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
