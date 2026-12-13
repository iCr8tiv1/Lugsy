/**
 * Field work in the workers, through the real relay: an installed job's tires leave the van's stock,
 * a customer's erasure deletes the photos and signatures on their jobs, and the GPS trail's daily
 * partitions are kept by the retention sweep.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer, eraseCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createVan } from '@lugsy/dispatch';
import { assignJob, completeMedia, createJob, createMedia, recordProgress, transitionJob } from '@lugsy/jobs';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { createQuote, decideQuote } from '@lugsy/quote';
import { memoryStorage } from '@lugsy/storage-adapter';
import { createStockLocation, onHand } from '@lugsy/supply';
import { buildConsumers } from '../src/consumers';
import { relayOnce } from '../src/relay';
import { sweepPingPartitions } from '../src/retention';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
const storage = memoryStorage();
const consumers = buildConsumers({ payments: createTestPaymentsProvider({ webhookSecret: 'whsec_field_worker_01' }).provider, distributors: {}, storage });
const relay = () => relayOnce(db, consumers, { batchSize: 200, leaseSeconds: 60, maxAttempts: 3, now: () => Date.now(), random: () => 0 });

const u = { boss: randomUUID(), tech: randomUUID() };
const org = randomUUID();
const productId = randomUUID();
let vanId = '';
let vanStock = '';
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
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Worker Boss' }, { id: u.tech, displayName: 'Worker Tech' }],
    organizations: [{ id: org, name: 'Field Worker Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: u.boss, roleKeys: ['owner'] }, { orgId: org, userId: u.tech, roleKeys: ['technician'] }],
  });
  await owner.query("insert into catalog.tire_products (id, brand, model, size) values ($1, 'Bridgestone', 'Blizzak', '225/65R17')", [productId]);
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    vanId = (await createVan(tx, { name: 'Worker Van', capabilities: { maxRimIn: 22 }, home: { lat: 42.3, lng: -71.0 } })).id;
    vanStock = ok(await createStockLocation(tx, { kind: 'van', name: 'Worker Van stock', vanId, isDefaultHub: false })).location.id;
  });
});
beforeEach(() => owner.query('delete from core.outbox'));

/** A job on the van, on site, for the given customer details. */
async function onSiteJob(): Promise<{ jobId: string; customerId: string }> {
  return as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Worker Customer', marketingOk: false, allowDuplicate: true }));
    const v = await addVehicle(tx, c.customer.id, { make: 'Volvo', model: 'XC60', frontTireSize: '225/65R17' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '4 Relay Rd', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Bridgestone Blizzak 225/65R17', unitPriceCents: 17000, productId }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    const job = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: ago(30), end: new Date(Date.now() + 7_200_000).toISOString() } })).job;
    ok(await assignJob(tx, p, job.id, { version: job.version, userId: u.tech }, { vanId }));
    ok(await recordProgress(tx, p, job.id, { to: 'on_site', at: ago(5) }, Date.now()));
    return { jobId: job.id, customerId: c.customer.id };
  });
}

describe('installing a job', () => {
  it('takes its tires out of the van’s stock once, through the relay', async () => {
    const { jobId } = await onSiteJob();
    await as('boss', async (tx, p) => {
      const j = (await tx.query<{ version: number }>('select version from jobs.jobs where id = $1', [jobId])).rows[0]!;
      ok(await transitionJob(tx, p, jobId, { to: 'installed', version: j.version }));
    });
    await relay();
    const moves = (await owner.query<{ reason: string; quantity: number; from_location_id: string }>("select reason, quantity, from_location_id from supply.stock_moves where job_id = $1", [jobId])).rows;
    expect(moves).toEqual([{ reason: 'install', quantity: 4, from_location_id: vanStock }]);
    // Running the relay again moves nothing more (recordInstall itself is idempotent: supply's tests).
    await relay();
    expect((await owner.query<{ n: number }>("select count(*)::int n from supply.stock_moves where job_id = $1", [jobId])).rows[0]?.n).toBe(1);
    expect(await as('boss', (tx) => onHand(tx, vanStock))).toEqual([expect.objectContaining({ productId, quantity: -4 })]);
  });
});

describe('erasing a customer', () => {
  it('deletes the photos and signature on their jobs', async () => {
    const { jobId, customerId } = await onSiteJob();
    for (const kind of ['before', 'signature'] as const) {
      const m = ok(await as('tech', (tx, p) => createMedia(tx, p, storage, jobId, { kind, contentType: 'image/jpeg', bytes: 2, takenAt: ago(1) }, Date.now())));
      storage.acceptUpload(m.upload.url, new Uint8Array([1, 2]), 'image/jpeg');
      ok(await as('tech', (tx, p) => completeMedia(tx, p, storage, jobId, m.media.id)));
    }
    expect(storage.keys().filter((k) => k.includes(jobId))).toHaveLength(2);
    await owner.query('delete from core.outbox');
    await tenancy.forSystem({ orgId: org, correlationId: randomUUID() }, (tx) => eraseCustomer(tx, customerId));
    await relay();
    expect(storage.keys().filter((k) => k.includes(jobId))).toEqual([]);
    const statuses = (await owner.query<{ status: string }>('select status from jobs.job_media where job_id = $1', [jobId])).rows.map((r) => r.status);
    expect(statuses).toEqual(['erased', 'erased']);
  });
});

describe('the GPS trail', () => {
  it('keeps the coming week’s daily partitions in the retention sweep', async () => {
    await sweepPingPartitions(db, 30);
    const days = (await owner.query<{ n: number }>("select count(*)::int n from pg_class where relname ~ '^van_pings_\\d{8}$' and to_date(substring(relname from 11 for 8), 'YYYYMMDD') > (now() at time zone 'utc')::date")).rows[0]?.n;
    expect(days).toBeGreaterThanOrEqual(7);
  });
});
