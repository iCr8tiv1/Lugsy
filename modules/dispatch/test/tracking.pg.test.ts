/**
 * The customer's tracking page against real Postgres (ADR 0028): what a link shows at each stage, the
 * van only while on the way and only when its position is fresh, the arrival estimate, links that stop
 * working after a finished job, and nothing personal in the answer.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { assignJob, createJob, recordProgress, trackingLinkFor, trackingTarget } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import { trackJob } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), tech: randomUUID() };
const org = randomUUID();
const van = randomUUID();
const site = { lat: 27.9, lng: -82.5 };

async function as<T>(who: keyof typeof u, fn: (tx: Tx, p: Principal) => Promise<T>): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const system = <T>(fn: (tx: Tx) => Promise<T>) => tenancy.forSystem({ orgId: org, correlationId: randomUUID() }, fn);
const publicTx = <T>(fn: (tx: Tx) => Promise<T>) => tenancy.forPublic({ correlationId: randomUUID() }, fn);
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Sam Ortiz' }, { id: u.tech, displayName: 'Alex Rivera' }],
    organizations: [{ id: org, name: 'Bay Tire Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.tech, roleKeys: ['technician'] },
    ],
  });
  await owner.query("insert into dispatch.vans (id, org_id, name) values ($1, $2, 'Van 3')", [van, org]);
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: [] } });
    await publishRuleSet(tx, d.id, 1);
  });
});

/** A booked job with its link; the van is put on it the way assignment through a shift would. */
async function jobWithLink() {
  const job = await as('boss', async (tx, p) => {
    const c = await createCustomer(tx, { name: 'Maria Lopez', email: 'maria@example.com', marketingOk: false, allowDuplicate: true });
    if (!c.ok) throw new Error('customer');
    const vehicle = await addVehicle(tx, c.customer.id, { make: 'Toyota', model: 'RAV4' });
    const location = await addLocation(tx, c.customer.id, { label: 'Home', address: { line1: '1 Bay St', city: 'Tampa', region: 'FL', postalCode: '33611', country: 'US' }, ...site });
    const q = await createQuote(tx, { customerId: c.customer.id, vehicleId: vehicle?.id, tire: { description: 'Test tire', unitPriceCents: 15000 }, tireCount: 4 });
    if (!q.ok) throw new Error(q.reason);
    await decideQuote(tx, q.quote.id, 1, 'accepted');
    const j = await createJob(tx, p, { quoteId: q.quote.id, locationId: location?.id ?? '', window: { start: hours(-1), end: hours(2) } });
    if (!j.ok) throw new Error(j.reason);
    return j.job;
  });
  const token = (await system((tx) => trackingLinkFor(tx, job.id)))!;
  return { jobId: job.id, version: job.version, token };
}

/**
 * Sets up a state the API cannot reach in a test's time (a van from a shift, a job finished days ago)
 * by writing as the owner with triggers off, on one connection.
 */
async function withoutTriggers(sql: string, params: unknown[]) {
  const c = await owner.connect();
  try {
    await c.query('set session_replication_role = replica');
    await c.query(sql, params);
  } finally {
    await c.query('set session_replication_role = origin');
    c.release();
  }
}

const track = async (token: string, now = new Date()) => {
  const target = await publicTx((tx) => trackingTarget(tx, token));
  if (!target) return null;
  return tenancy.forSystem({ orgId: target.orgId, correlationId: randomUUID() }, (tx) => trackJob(tx, target.jobId, now));
};
const putVan = (lat: number, lng: number, at: Date) =>
  owner.query(
    `insert into dispatch.van_positions (org_id, van_id, at, point, h3_r9) values ($1, $2, $3, extensions.st_setsrid(extensions.st_makepoint($5, $4), 4326)::extensions.geography, 'test')
     on conflict (org_id, van_id) do update set at = excluded.at, point = excluded.point`,
    [org, van, at, lat, lng],
  );

describe('tracking links', () => {
  it('lead a request with no organization to one job, and nothing else', async () => {
    const { jobId, token } = await jobWithLink();
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await publicTx((tx) => trackingTarget(tx, token))).toEqual({ orgId: org, jobId });
    expect(await publicTx((tx) => trackingTarget(tx, 'A'.repeat(32)))).toBeNull();
    expect(await publicTx((tx) => trackingTarget(tx, "x' or '1'='1"))).toBeNull();
    // The table itself is invisible to a request with no organization.
    expect((await publicTx((tx) => tx.query('select 1 from jobs.tracking_links'))).rows).toEqual([]);
  });

  it('show the stage, then the technician, then the van with an arrival estimate while on the way', async () => {
    const { jobId, version, token } = await jobWithLink();
    expect(await track(token)).toMatchObject({ company: { name: 'Bay Tire Co' }, phase: 'scheduled', technician: null, van: null, etaMinutes: null });

    await as('boss', (tx, p) => assignJob(tx, p, jobId, { version, userId: u.tech }));
    await withoutTriggers('update jobs.jobs set assigned_van_id = $1 where id = $2', [van, jobId]);
    await putVan(27.95, -82.46, new Date());
    // Assigned but not on the way: the technician's first name, no van.
    expect(await track(token)).toMatchObject({ phase: 'scheduled', technician: { firstName: 'Alex' }, van: null });

    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: new Date().toISOString() }, Date.now()));
    const onTheWay = await track(token);
    expect(onTheWay).toMatchObject({ phase: 'on_the_way', technician: { firstName: 'Alex' }, van: { lat: 27.95, lng: -82.46 } });
    expect(onTheWay!.etaMinutes).toBeGreaterThan(5);
    expect(onTheWay!.etaMinutes).toBeLessThan(30);
    // Nothing personal: no customer name, contact, address or the site's coordinates.
    expect(JSON.stringify(onTheWay)).not.toMatch(/Maria|maria@|Bay St|33611|-82\.5[^0-9]/);

    // A position older than ten minutes is not shown.
    await putVan(27.95, -82.46, new Date(Date.now() - 11 * 60_000));
    expect(await track(token)).toMatchObject({ phase: 'on_the_way', van: null, etaMinutes: null });

    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: new Date().toISOString() }, Date.now()));
    await putVan(27.9, -82.5, new Date());
    expect(await track(token)).toMatchObject({ phase: 'arrived', van: null });
  });

  it('stop working three days after a finished job last changed', async () => {
    const { jobId, token } = await jobWithLink();
    await withoutTriggers("update jobs.jobs set status = 'closed', updated_at = now() - interval '2 days' where id = $1", [jobId]);
    expect(await track(token)).toMatchObject({ phase: 'done' });
    await withoutTriggers("update jobs.jobs set updated_at = now() - interval '4 days' where id = $1", [jobId]);
    expect(await track(token)).toBeNull();
  });
});
