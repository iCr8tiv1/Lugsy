/**
 * Supply in the workers: a booked job's tires ordered automatically, and late orders flagged.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createTestDistributor } from '@lugsy/distributors-adapter';
import { createJob, listExceptions } from '@lugsy/jobs';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { memoryStorage } from '@lugsy/storage-adapter';
import { createQuote, decideQuote } from '@lugsy/quote';
import { createDistributorAccount, createStockLocation, listSupplierOrders } from '@lugsy/supply';
import { buildConsumers } from '../src/consumers';
import { relayOnce } from '../src/relay';
import { sweepLateOrders } from '../src/retention';

/** The rows of a page; a refused cursor fails the test. */
const items = <T>(r: { ok: true; items: T[] } | { ok: false; reason: string }): T[] => {
  if (!r.ok) throw new Error(r.reason);
  return r.items;
};
const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
const test = createTestDistributor();
const consumers = buildConsumers({ payments: createTestPaymentsProvider({ webhookSecret: 'whsec_supply_worker_01' }).provider, distributors: { test: test.distributor }, storage: memoryStorage() });
const relay = () => relayOnce(db, consumers, { batchSize: 200, leaseSeconds: 60, maxAttempts: 3, now: () => Date.now(), random: () => 0 });

const boss = randomUUID();
const org = randomUUID();
const productId = randomUUID();
async function as<T>(fn: (tx: Tx, p: Principal) => Promise<T>): Promise<T> {
  return tenancy.forOrg({ userId: boss, orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}

beforeAll(async () => {
  await seedFixture(owner, { users: [{ id: boss, displayName: 'Auto Boss' }], organizations: [{ id: org, name: 'Auto Supply Co', kind: 'fleet_operator', planKey: 'fleet' }], memberships: [{ orgId: org, userId: boss, roleKeys: ['owner'] }] });
  await owner.query("insert into catalog.tire_products (id, brand, model, size) values ($1, 'Pirelli', 'Scorpion', '235/60R18')", [productId]);
  await as(async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    await createDistributorAccount(tx, { test: test.distributor }, { distributorKey: 'test', name: 'Test Distributor', accountRef: 'T-1', isDefault: true, settings: { autoOrder: true, confirmLeadHours: 24, receiveLeadHours: 3 } });
    await createStockLocation(tx, { kind: 'hub', name: 'Hub', isDefaultHub: true });
  });
});
beforeEach(() => owner.query('delete from core.outbox'));

async function book(): Promise<string> {
  return as(async (tx, p) => {
    const c = await createCustomer(tx, { name: 'Auto Customer', marketingOk: false, allowDuplicate: true });
    if (!c.ok) throw new Error('customer');
    const v = await addVehicle(tx, c.customer.id, { make: 'Kia', model: 'Sorento', frontTireSize: '235/60R18' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '8 Auto Ave', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const q = await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Pirelli Scorpion 235/60R18', unitPriceCents: 18000, productId }, tireCount: 4 });
    if (!q.ok) throw new Error('quote');
    await decideQuote(tx, q.quote.id, 1, 'accepted');
    const start = Date.now() + 3 * 86_400_000;
    const j = await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: new Date(start).toISOString(), end: new Date(start + 7_200_000).toISOString() } });
    if (!j.ok) throw new Error('job');
    return j.job.id;
  });
}

describe('supply in the workers', () => {
  it('orders a booked job’s tires automatically, once, even when the event is delivered again', async () => {
    const jobId = await book();
    await relay();
    const orders = (await as((tx) => listSupplierOrders(tx, { limit: 200 }).then(items))).filter((o) => o.jobId === jobId);
    expect(orders.map((o) => [o.status, o.lines[0]?.quantity])).toEqual([['confirmed', 4]]);
    const ev = (await owner.query("select id, occurred_at::text as at from core.event_log where org_id = $1 and event_type = 'job.status_changed' and aggregate_id = $2 and payload->>'to' = 'booked'", [org, jobId])).rows[0];
    await owner.query("delete from core.event_deliveries where event_id = $1 and consumer = 'supply.auto_order'", [ev.id]);
    await owner.query("insert into core.outbox (event_id, occurred_at, topic) values ($1, $2, 'job.status_changed')", [ev.id, ev.at]);
    await relay();
    expect((await as((tx) => listSupplierOrders(tx, { limit: 200 }).then(items))).filter((o) => o.jobId === jobId)).toHaveLength(1);
  });

  it('flags late orders in every organization through the narrow system view', async () => {
    const jobId = await book();
    await relay();
    await owner.query("update supply.supplier_orders set receive_by = now() - interval '5 minutes', confirm_by = now() - interval '1 hour' where job_id = $1", [jobId]);
    expect(await sweepLateOrders(db)).toBeGreaterThanOrEqual(1);
    expect((await as((tx) => listExceptions(tx, { status: 'open', jobId }).then(items))).map((e) => e.code)).toEqual(['tires_late']);
    await expect(db.sweep((tx) => tx.query('select external_ref from supply.supplier_orders'))).rejects.toThrow(/permission denied/);
  });
});
