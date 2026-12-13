/**
 * The automatic charge of a card saved at booking, driven by the real relay against Postgres.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { assignTechnician, createShift } from '@lugsy/dispatch';
import { createJob, getJob, transitionJob } from '@lugsy/jobs';
import { createPayment, listJobPayments, setProviderAccount } from '@lugsy/money';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { memoryStorage } from '@lugsy/storage-adapter';
import { createQuote, decideQuote } from '@lugsy/quote';
import { buildConsumers } from '../src/consumers';
import { relayOnce } from '../src/relay';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
// Two providers, as in a deployment: the API's saved the card, the workers' own charges it.
const apiProvider = createTestPaymentsProvider({ webhookSecret: 'whsec_workers_test_0002' });
const workersProvider = createTestPaymentsProvider({ webhookSecret: 'whsec_workers_test_0002' });
const consumers = buildConsumers({ payments: workersProvider.provider, distributors: {}, storage: memoryStorage() });
const options = { batchSize: 100, leaseSeconds: 60, maxAttempts: 3, now: () => Date.now(), random: () => 0 };

const u = { boss: randomUUID(), tech: randomUUID() };
const org = randomUUID();
async function as<T>(who: keyof typeof u, fn: (tx: Tx, p: Principal) => Promise<T>): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const base = Date.now() + 70 * 86_400_000;
const at = (h: number) => new Date(base + h * 3_600_000).toISOString();
let slot = 0;

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Charge Boss' }, { id: u.tech, displayName: 'Charge Tech' }],
    organizations: [{ id: org, name: 'Charge Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: u.boss, roleKeys: ['owner'] }, { orgId: org, userId: u.tech, roleKeys: ['technician'] }],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    ok(await setProviderAccount(tx, apiProvider.provider, 'acct_test_enabled'));
    ok(await createShift(tx, { userId: u.tech, start: at(0), end: at(16) }));
  });
});
// Other suites share this database and clear the outbox the same way.
beforeEach(() => owner.query('delete from core.outbox'));

/** A booked job, optionally with a card saved for it at booking, driven to installed by the technician. */
async function installedJob(savedCard: boolean): Promise<string> {
  slot += 1;
  const jobId = await as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Charge Customer', marketingOk: false, allowDuplicate: true }));
    const l = await addLocation(tx, c.customer.id, { address: { line1: '4 Charge St', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const v = await addVehicle(tx, c.customer.id, { make: 'Honda', model: 'Pilot' });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Test tire', unitPriceCents: 11000 }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    const job = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: at(slot), end: at(slot + 1) } })).job;
    return ok(await assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech })).job.id;
  });
  if (savedCard) {
    const id = randomUUID().replace(/-/g, '');
    await owner.query(
      `insert into money.card_setups (org_id, provider, account_ref, setup_ref, customer_ref, payment_method_ref, status, booking_id, job_id)
       values ($1, 'test', 'acct_test_enabled', $2, $3, $4, 'saved', $5, $6)`,
      [org, `test_seti_${id}`, `test_cus_${id}`, `test_pm_${id}`, randomUUID(), jobId],
    );
  }
  for (const to of ['en_route', 'on_site', 'installed'] as const) {
    const j = await as('tech', (tx, p) => getJob(tx, p, jobId));
    ok(await as('tech', (tx, p) => transitionJob(tx, p, jobId, { to, version: j?.version ?? 0 })));
  }
  return jobId;
}
const installedEvent = async (jobId: string) =>
  (await owner.query("select id, occurred_at::text as occurred_at from core.event_log where event_type = 'job.status_changed' and aggregate_id = $1 and payload->>'to' = 'installed'", [jobId])).rows[0] as { id: string; occurred_at: string };

describe('money.charge_saved_card consumer', () => {
  it('charges the card saved at booking once the job is installed, once, even when the event is delivered again', async () => {
    const jobId = await installedJob(true);
    expect(await relayOnce(db, consumers, options)).toMatchObject({ retried: 0, deadLettered: 0 });
    const ev = await installedEvent(jobId);
    const [p, ...more] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(more).toEqual([]);
    // The payment's id is the event's: a retry reuses the provider's idempotency key.
    expect(p).toMatchObject({ id: ev.id, status: 'pending', savedCard: true, failureCode: null });

    await owner.query("delete from core.event_deliveries where event_id = $1 and consumer = 'money.charge_saved_card'", [ev.id]);
    await owner.query("insert into core.outbox (event_id, occurred_at, topic) values ($1, $2, 'job.status_changed')", [ev.id, ev.occurred_at]);
    expect(await relayOnce(db, consumers, options)).toMatchObject({ retried: 0 });
    expect(await as('boss', (tx) => listJobPayments(tx, jobId))).toHaveLength(1);

    // The technician opening payment on the phone gets the same payment, not a second one.
    const again = ok(await as('tech', (tx) => createPayment(tx, apiProvider.provider, jobId)));
    expect(again.payment.id).toBe(ev.id);
  });

  it('leaves a declined card’s payment open for the technician to take another card', async () => {
    workersProvider.setSavedCardOutcome('declined');
    try {
      const jobId = await installedJob(true);
      expect(await relayOnce(db, consumers, options)).toMatchObject({ retried: 0, deadLettered: 0 });
      expect(await as('boss', (tx) => listJobPayments(tx, jobId))).toMatchObject([{ status: 'pending', savedCard: true, failureCode: 'card_declined' }]);
    } finally {
      workersProvider.setSavedCardOutcome('succeeded');
    }
  });

  it('starts nothing for a job without a saved card: the technician collects on site', async () => {
    const jobId = await installedJob(false);
    expect(await relayOnce(db, consumers, options)).toMatchObject({ retried: 0, deadLettered: 0 });
    expect(await as('boss', (tx) => listJobPayments(tx, jobId))).toEqual([]);
  });
});
