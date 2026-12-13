/**
 * Retention of abandoned online bookings, and forgetting saved cards when a customer is erased.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer, eraseCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { bookQuote } from '@lugsy/jobs';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { memoryStorage } from '@lugsy/storage-adapter';
import { createQuote, decideQuote } from '@lugsy/quote';
import { buildConsumers } from '../src/consumers';
import { relayOnce } from '../src/relay';
import { sweepAbandonedBookings } from '../src/retention';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
const org = randomUUID();
const other = randomUUID();
const sys = <T>(fn: (tx: Tx) => Promise<T>, orgId = org) => tenancy.forSystem({ orgId, correlationId: randomUUID() }, fn);

beforeAll(async () => {
  await seedFixture(owner, {
    users: [],
    organizations: [
      { id: org, name: 'Sweep Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Sweep Other', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [],
  });
});

const insertBooking = (orgId: string, expiresAgo: string, status = 'awaiting_card') =>
  owner.query<{ id: string }>(
    `insert into booking.online_bookings (org_id, idempotency_key, request_hash, status, window_start, window_end, offer_id, tire_count,
                                          unit_price_cents, total_cents, currency, hold_id, expires_at, details, customer_id, job_id, confirmed_at)
     values ($1, $2, 'h', $3, now() + interval '3 days', now() + interval '3 days 2 hours', gen_random_uuid(), 4, 10000, 50000, 'USD',
             gen_random_uuid(), now() - $4::interval, $5::jsonb, null, null, null) returning id`,
    [orgId, `key-${randomUUID()}`, status, expiresAgo, JSON.stringify({ contact: { name: 'Gone Customer', phone: '+16175550188' } })],
  );

describe('abandoned online bookings', () => {
  it('expires bookings abandoned for a day in every organization, clearing their details, and leaves recent ones', async () => {
    const old = (await insertBooking(org, '2 days')).rows[0]?.id;
    const otherOld = (await insertBooking(other, '30 hours')).rows[0]?.id;
    const recent = (await insertBooking(org, '1 hour')).rows[0]?.id;
    expect(await sweepAbandonedBookings(db)).toBeGreaterThanOrEqual(2);
    const rows = (await owner.query('select id, status, failure_code, details from booking.online_bookings where id = any($1::uuid[])', [[old, otherOld, recent]])).rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(old)).toMatchObject({ status: 'expired', failure_code: 'expired', details: null });
    expect(byId.get(otherOld)).toMatchObject({ status: 'expired', details: null });
    expect(byId.get(recent)).toMatchObject({ status: 'awaiting_card' });
    expect(byId.get(recent)?.details).not.toBeNull();
    const ev = await owner.query("select actor_kind, payload from core.event_log where event_type = 'booking.failed' and aggregate_id = $1", [old]);
    expect(ev.rows[0]).toMatchObject({ actor_kind: 'system', payload: { bookingId: old, failureCode: 'expired' } });
  });

  it('never lets the workers’ system role read the contact details it is clearing', async () => {
    await insertBooking(org, '3 days');
    await expect(db.sweep((tx) => tx.query('select details from booking.online_bookings'))).rejects.toThrow(/permission denied/);
  });
});

describe('erasing a customer forgets their saved cards', () => {
  it('removes the card saved for the customer’s job when the erasure event is delivered', async () => {
    const provider = createTestPaymentsProvider({ webhookSecret: 'whsec_retention_test_01' });
    const jobId = await sys(async (tx) => {
      const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
      await publishRuleSet(tx, d.id, 1);
      const c = await createCustomer(tx, { name: 'Erase Me', phone: '+16175550177', marketingOk: false, allowDuplicate: true });
      if (!c.ok) throw new Error('customer');
      const v = await addVehicle(tx, c.customer.id, { make: 'Honda', model: 'Fit', frontTireSize: '185/55R16' });
      const l = await addLocation(tx, c.customer.id, { address: { line1: '1 Gone Way', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
      const q = await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Test 185/55R16', unitPriceCents: 9000 }, tireCount: 2 });
      if (!q.ok) throw new Error('quote');
      await decideQuote(tx, q.quote.id, q.quote.version, 'accepted');
      const j = await bookQuote(tx, { quoteId: q.quote.id, locationId: l?.id ?? '', vehicleId: v?.id, window: { start: new Date(Date.now() + 5 * 86_400_000).toISOString(), end: new Date(Date.now() + 5 * 86_400_000 + 7_200_000).toISOString() } });
      if (!j.ok) throw new Error('job');
      return { jobId: j.jobId, customerId: c.customer.id };
    });
    await owner.query(
      `insert into money.card_setups (org_id, provider, account_ref, setup_ref, customer_ref, payment_method_ref, status, booking_id, job_id)
       values ($1, 'test', 'acct_test_enabled', $2, 'test_cus_x', 'test_pm_x', 'saved', gen_random_uuid(), $3)`,
      [org, `test_seti_${randomUUID()}`, jobId.jobId],
    );
    await owner.query('delete from core.outbox');
    await sys((tx) => eraseCustomer(tx, jobId.customerId));
    const now = Date.now();
    await relayOnce(db, buildConsumers({ payments: provider.provider, distributors: {}, storage: memoryStorage() }), { batchSize: 100, leaseSeconds: 60, maxAttempts: 3, now: () => now, random: () => 0 });
    const card = (await owner.query('select status, customer_ref, payment_method_ref from money.card_setups where job_id = $1', [jobId.jobId])).rows[0];
    expect(card).toEqual({ status: 'removed', customer_ref: null, payment_method_ref: null });
  });
});
