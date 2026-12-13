/**
 * The refund consumer, driven by the real relay against Postgres.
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
import { applyProviderEvent, createPayment, listJobPayments, requestRefund, setProviderAccount } from '@lugsy/money';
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
const provider = createTestPaymentsProvider({ webhookSecret: 'whsec_workers_test_0001' });
const consumers = buildConsumers({ payments: provider.provider, distributors: {}, storage: memoryStorage() });
const clock = { now: Date.now() };
const options = { batchSize: 100, leaseSeconds: 60, maxAttempts: 3, now: () => clock.now, random: () => 0 };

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
const base = Date.now() + 60 * 86_400_000;
const at = (h: number) => new Date(base + h * 3_600_000).toISOString();
let slot = 0;

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Refund Boss' }, { id: u.tech, displayName: 'Refund Tech' }],
    organizations: [{ id: org, name: 'Refund Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: u.boss, roleKeys: ['owner'] }, { orgId: org, userId: u.tech, roleKeys: ['technician'] }],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    ok(await setProviderAccount(tx, provider.provider, 'acct_test_enabled'));
    ok(await createShift(tx, { userId: u.tech, start: at(0), end: at(16) }));
  });
});
// The relay suite shares this database and clears the outbox the same way.
beforeEach(() => owner.query('delete from core.outbox'));

/** A paid job and a refund requested against it; returns the refund's id. */
async function requestedRefund(amountCents: number): Promise<{ jobId: string; refundId: string }> {
  slot += 1;
  const jobId = await as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Refund Customer', marketingOk: false, allowDuplicate: true }));
    const l = await addLocation(tx, c.customer.id, { address: { line1: '9 Refund Rd', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const v = await addVehicle(tx, c.customer.id, { make: 'Ford', model: 'F-150' });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Test tire', unitPriceCents: 10000 }, tireCount: 2 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    const job = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: at(slot), end: at(slot + 1) } })).job;
    return ok(await assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech })).job.id;
  });
  for (const to of ['en_route', 'on_site', 'installed'] as const) {
    const j = await as('tech', (tx, p) => getJob(tx, p, jobId));
    ok(await as('tech', (tx, p) => transitionJob(tx, p, jobId, { to, version: j?.version ?? 0 })));
  }
  const { payment } = ok(await as('tech', (tx) => createPayment(tx, provider.provider, jobId)));
  await tenancy.forSystem({ orgId: org, correlationId: randomUUID() }, (tx) =>
    applyProviderEvent(tx, 'test', { kind: 'payment_succeeded', eventId: `evt_${randomUUID()}`, orgId: org, lugsyId: payment.id, accountRef: 'acct_test_enabled', providerRef: `test_pi_${payment.id.replace(/-/g, '')}`, amountCents: payment.amountCents, currency: 'USD' }),
  );
  const refunded = ok(await as('boss', (tx, p) => requestRefund(tx, p, payment.id, { amountCents, reason: 'customer_request' })));
  return { jobId, refundId: refunded.payment.refunds[0]?.id ?? '' };
}
const refundRow = async (id: string) => (await owner.query('select status, provider_ref, failure_code from money.refunds where id = $1', [id])).rows[0];

describe('money.refunds consumer', () => {
  it('sends a requested refund to the provider once, even when the event is delivered again', async () => {
    provider.setRefundOutcome('pending');
    const { refundId } = await requestedRefund(1500);
    const calls = provider.refundCalls();
    expect((await relayOnce(db, consumers, options))).toMatchObject({ retried: 0, deadLettered: 0 });
    expect(await refundRow(refundId)).toMatchObject({ status: 'pending', provider_ref: `test_re_${refundId.replace(/-/g, '')}` });
    expect(provider.refundCalls()).toBe(calls + 1);

    // A full redelivery, as if the delivery record had been lost: the consumer runs again and finds the refund already sent.
    // occurred_at stays text: a JavaScript Date would drop the microseconds the event log is keyed on.
    const ev = (await owner.query("select id, occurred_at::text as occurred_at from core.event_log where event_type = 'refund.requested' and aggregate_id = $1", [refundId])).rows[0];
    await owner.query("delete from core.event_deliveries where event_id = $1 and consumer = 'money.refunds'", [ev.id]);
    await owner.query("insert into core.outbox (event_id, occurred_at, topic) values ($1, $2, 'refund.requested')", [ev.id, ev.occurred_at]);
    expect(await relayOnce(db, consumers, options)).toMatchObject({ completed: 1, retried: 0 });
    expect(provider.refundCalls()).toBe(calls + 1);
  });

  it('books a refund the provider completes at once, and moves the job’s payment to partially refunded', async () => {
    provider.setRefundOutcome('succeeded');
    const { jobId, refundId } = await requestedRefund(2000);
    await relayOnce(db, consumers, options);
    expect((await refundRow(refundId))?.status).toBe('succeeded');
    const [p] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(p).toMatchObject({ status: 'partially_refunded', refundedCents: 2000 });
    expect(await owner.query("select count(*)::int n from core.event_log where event_type = 'refund.succeeded' and aggregate_id = $1", [refundId]).then((r) => r.rows[0]?.n)).toBe(1);
  });

  it('records a refusal as a failed refund, without retrying', async () => {
    provider.setRefundOutcome('failed');
    const { refundId } = await requestedRefund(500);
    expect((await relayOnce(db, consumers, options))).toMatchObject({ retried: 0, deadLettered: 0 });
    expect(await refundRow(refundId)).toMatchObject({ status: 'failed', failure_code: 'charge_disputed' });
    provider.setRefundOutcome('pending');
  });
});
