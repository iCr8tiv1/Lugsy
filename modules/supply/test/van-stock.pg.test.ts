/**
 * Van stock against real Postgres: loading a van from the hub, and an installed job's tires leaving
 * the van's stock exactly once. Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner
 * login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createVan } from '@lugsy/dispatch';
import { assignJob, createJob, transitionJob } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import { createStockLocation, loadStock, onHand, recordInstall } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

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
const product = { id: randomUUID(), upc: String(Date.now() + 7).padStart(12, '0').slice(-12) };
let hub = '';
let van = '';
let vanStock = '';
let slot = 0;

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Stock Boss' }, { id: u.tech, displayName: 'Stock Tech' }],
    organizations: [{ id: org, name: 'Van Stock Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: u.boss, roleKeys: ['owner'] }, { orgId: org, userId: u.tech, roleKeys: ['technician'] }],
  });
  await owner.query(`insert into catalog.tire_products (id, brand, model, size, identifiers) values ($1, 'Goodyear', 'Assurance', '215/55R17', $2::jsonb)`, [product.id, JSON.stringify({ upc: product.upc })]);
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    hub = ok(await createStockLocation(tx, { kind: 'hub', name: 'Main hub', isDefaultHub: true })).location.id;
    van = (await createVan(tx, { name: 'Van Seven', capabilities: { maxRimIn: 22 }, home: { lat: 42.3, lng: -71.0 } })).id;
    vanStock = ok(await createStockLocation(tx, { kind: 'van', name: 'Van Seven stock', vanId: van, isDefaultHub: false })).location.id;
  });
});

/** A job for four tires taken to installed (or only on site), on the van or without one. */
async function installedJob(o: { onVan: boolean; catalogTire?: boolean; stopAt?: 'on_site' }): Promise<string> {
  slot += 1;
  const start = Date.now() + slot * 3_600_000;
  return as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Stock Customer', marketingOk: false, allowDuplicate: true }));
    const v = await addVehicle(tx, c.customer.id, { make: 'Mazda', model: 'CX-5', frontTireSize: '215/55R17' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '8 Van Way', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Goodyear Assurance 215/55R17', unitPriceCents: 14000, ...(o.catalogTire === false ? {} : { productId: product.id }) }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    const job = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: new Date(start).toISOString(), end: new Date(start + 7_200_000).toISOString() } })).job;
    let j = ok(await assignJob(tx, p, job.id, { version: job.version, userId: u.tech }, { vanId: o.onVan ? van : null })).job;
    for (const to of o.stopAt ? (['en_route', 'on_site'] as const) : (['en_route', 'on_site', 'installed'] as const)) j = ok(await transitionJob(tx, p, job.id, { to, version: j.version })).job;
    return job.id;
  });
}

describe('loading a van', () => {
  it('moves tires from the hub to the van by product or barcode, one stock move per line', async () => {
    const r = await as('tech', (tx, p) => loadStock(tx, { fromLocationId: hub, toLocationId: vanStock, items: [{ productId: product.id, quantity: 4 }, { upc: product.upc, quantity: 4 }] }, p.userId));
    expect(ok(r).load).toMatchObject({ fromLocationId: hub, toLocationId: vanStock, units: 8 });
    expect(ok(r).load.lines.map((l) => [l.description, l.quantity])).toEqual([['Goodyear Assurance 215/55R17', 4], ['Goodyear Assurance 215/55R17', 4]]);
    const moves = (await owner.query<{ reason: string; quantity: number; scanned_by: string }>('select reason, quantity, scanned_by from supply.stock_moves where org_id = $1 order by moved_at, id', [org])).rows;
    expect(moves).toEqual([{ reason: 'load', quantity: 4, scanned_by: u.tech }, { reason: 'load', quantity: 4, scanned_by: u.tech }]);
    expect(await as('tech', (tx) => onHand(tx, vanStock))).toEqual([expect.objectContaining({ productId: product.id, quantity: 8 })]);
  });

  it('refuses unknown places, barcodes and jobs', async () => {
    expect(await as('tech', (tx, p) => loadStock(tx, { fromLocationId: hub, toLocationId: randomUUID(), items: [{ productId: product.id, quantity: 1 }] }, p.userId))).toEqual({ ok: false, reason: 'location_not_found' });
    expect(await as('tech', (tx, p) => loadStock(tx, { fromLocationId: hub, toLocationId: vanStock, items: [{ upc: '000000000001', quantity: 1 }] }, p.userId))).toEqual({ ok: false, reason: 'unknown_barcode', upc: '000000000001' });
    expect(await as('tech', (tx, p) => loadStock(tx, { fromLocationId: hub, toLocationId: vanStock, items: [{ productId: randomUUID(), quantity: 1 }] }, p.userId))).toMatchObject({ ok: false, reason: 'unknown_product' });
    expect(await as('tech', (tx, p) => loadStock(tx, { fromLocationId: hub, toLocationId: vanStock, items: [{ productId: product.id, quantity: 1, jobId: randomUUID() }] }, p.userId))).toEqual({ ok: false, reason: 'job_not_found' });
  });
});

describe('installing takes tires out of stock', () => {
  it('from the van, once, however often it is asked', async () => {
    const jobId = await installedJob({ onVan: true });
    const first = await as('boss', (tx) => recordInstall(tx, jobId));
    expect(first).toEqual({ ok: true, units: 4, fromLocationId: vanStock, untracked: 0 });
    expect(await as('boss', (tx) => recordInstall(tx, jobId))).toEqual({ ok: false, reason: 'already_recorded' });
    expect(await as('tech', (tx) => onHand(tx, vanStock))).toEqual([expect.objectContaining({ quantity: 4 })]);
    const sink = (await owner.query<{ kind: string; name: string }>("select kind, name from supply.stock_locations where org_id = $1 and kind = 'installed'", [org])).rows;
    expect(sink).toEqual([{ kind: 'installed', name: 'Installed on vehicles' }]);
    const ev = (await owner.query<{ payload: unknown }>("select payload from core.event_log where event_type = 'supply.stock_installed' and aggregate_id = $1", [jobId])).rows;
    expect(ev.map((e) => e.payload)).toEqual([{ jobId, fromLocationId: vanStock, units: 4 }]);
  });

  it('from the default hub when the job had no van; never for a job not yet installed or with no catalog tire', async () => {
    const noVan = await installedJob({ onVan: false });
    expect(await as('boss', (tx) => recordInstall(tx, noVan))).toMatchObject({ ok: true, fromLocationId: hub, units: 4 });
    const untracked = await installedJob({ onVan: true, catalogTire: false });
    expect(await as('boss', (tx) => recordInstall(tx, untracked))).toEqual({ ok: false, reason: 'no_tracked_tires' });
    const onSite = await installedJob({ onVan: true, stopAt: 'on_site' });
    expect(await as('boss', (tx) => recordInstall(tx, onSite))).toEqual({ ok: false, reason: 'not_installed' });
    expect(await as('boss', (tx) => recordInstall(tx, randomUUID()))).toEqual({ ok: false, reason: 'not_found' });
  });
});
