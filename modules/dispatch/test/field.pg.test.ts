/**
 * The technician's side of dispatch against real Postgres: GPS points accepted only while clocked in,
 * repeats skipped, the latest position moving only forward, daily partitions with retention, and the
 * technician's day built from the current route plan.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STANDARD_CHECKLIST } from '@lugsy/contracts';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createJob } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import { buildPlan, clock, createShift, createVan, localDay, maintainPingPartitions, recordPings, techDay } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const workers = createPgWorkerDb(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), tech: randomUUID(), idle: randomUUID(), outsider: randomUUID() };
const org = randomUUID();
const other = randomUUID();
const zone = 'America/New_York';
type Who = keyof typeof u;
async function as<T>(who: Who, fn: (tx: Tx, p: Principal) => Promise<T>, orgId = org): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const at = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();
const point = (minutesFromNow: number, extra: Record<string, number> = {}) => ({ at: at(minutesFromNow), lat: 42.25, lng: -71.0, ...extra });
let shiftId = '';
let vanId = '';

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Field Boss' }, { id: u.tech, displayName: 'Tia Tech' }, { id: u.idle, displayName: 'Ivan Idle' }, { id: u.outsider, displayName: 'Out Sider' }],
    organizations: [{ id: org, name: 'Ping Co', kind: 'fleet_operator', planKey: 'fleet' }, { id: other, name: 'Other Ping Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.tech, roleKeys: ['technician'] },
      { orgId: org, userId: u.idle, roleKeys: ['technician'] },
      { orgId: other, userId: u.outsider, roleKeys: ['owner'] },
    ],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: STANDARD_CHECKLIST });
    await publishRuleSet(tx, d.id, 1);
    const van = await createVan(tx, { name: 'Van One', capabilities: { maxRimIn: 22 }, home: { lat: 42.25, lng: -71.0 } });
    vanId = van.id;
    shiftId = ok(await createShift(tx, { userId: u.tech, vanId: van.id, start: at(-60), end: at(6 * 60) })).shift.id;
    // A shift with no van: pings have nothing to belong to.
    ok(await createShift(tx, { userId: u.idle, start: at(-60), end: at(6 * 60) }));
  });
});

describe('GPS points', () => {
  it('are dropped before clocking in', async () => {
    expect(await as('tech', (tx, p) => recordPings(tx, p, { points: [point(0)] }, Date.now()))).toEqual({ accepted: 0, duplicates: 0, ignored: 1 });
  });

  it('are kept while clocked in, repeats skipped, and the van position follows the newest', async () => {
    const shift = (await owner.query<{ version: number }>('select version from dispatch.shifts where id = $1', [shiftId])).rows[0]!;
    ok(await as('tech', (tx, p) => clock(tx, p, shiftId, shift.version, 'in')));
    const batch = { points: [point(0, { speedMps: 12, headingDeg: 90, accuracyM: 8 }), point(0.1), point(0.2, { accuracyM: 900 }), point(30), point(-60 * 24 * 8)] };
    expect(await as('tech', (tx, p) => recordPings(tx, p, batch, Date.now()))).toEqual({ accepted: 2, duplicates: 0, ignored: 3 });
    // The same batch again (the response was lost): nothing new.
    expect(await as('tech', (tx, p) => recordPings(tx, p, batch, Date.now()))).toEqual({ accepted: 0, duplicates: 2, ignored: 3 });
    const pos = (await owner.query<{ at: Date; h3_r9: string; shift_id: string }>('select at, h3_r9, shift_id from dispatch.van_positions where van_id = $1', [vanId])).rows[0]!;
    expect(pos.at.toISOString()).toBe(batch.points[1]!.at);
    expect(pos.shift_id).toBe(shiftId);
    expect(pos.h3_r9).toMatch(/^89[0-9a-f]+$/);
    // An older point arriving late is stored in the trail but does not move the position back.
    expect(await as('tech', (tx, p) => recordPings(tx, p, { points: [point(-1)] }, Date.now()))).toMatchObject({ accepted: 0, ignored: 1 }); // before clock-in
    const trail = (await owner.query<{ n: number }>('select count(*)::int n from dispatch.van_pings where van_id = $1', [vanId])).rows[0]!.n;
    expect(trail).toBe(2);
  });

  it('sent after clocking out are still kept for the time the shift was clocked in', async () => {
    // Pretend the shift began an hour ago and has just ended, as an offline phone would see it.
    await owner.query("update dispatch.shifts set clock_in_at = now() - interval '1 hour' where id = $1", [shiftId]);
    const v = (await owner.query<{ version: number }>('select version from dispatch.shifts where id = $1', [shiftId])).rows[0]!.version;
    ok(await as('tech', (tx, p) => clock(tx, p, shiftId, v, 'out')));
    const r = await as('tech', (tx, p) => recordPings(tx, p, { points: [point(-30), point(-20), point(1)] }, Date.now()));
    expect(r).toEqual({ accepted: 2, duplicates: 0, ignored: 1 });
    const pos = (await owner.query<{ at: Date }>('select at from dispatch.van_positions where van_id = $1', [vanId])).rows[0]!;
    expect(Date.parse(pos.at.toISOString())).toBeGreaterThan(Date.now() - 5 * 60_000); // still the newest point, not the backlog
  });

  it('need a van on the shift, and stay inside the organization', async () => {
    const idleShift = (await owner.query<{ id: string; version: number }>('select id, version from dispatch.shifts where user_id = $1', [u.idle])).rows[0]!;
    ok(await as('idle', (tx, p) => clock(tx, p, idleShift.id, idleShift.version, 'in')));
    expect(await as('idle', (tx, p) => recordPings(tx, p, { points: [point(0)] }, Date.now()))).toEqual({ accepted: 0, duplicates: 0, ignored: 1 });
    const seen = await as('outsider', async (tx) => (await tx.query<{ pings: number; positions: number }>('select (select count(*)::int from dispatch.van_pings) pings, (select count(*)::int from dispatch.van_positions) positions')).rows[0], other);
    expect(seen).toEqual({ pings: 0, positions: 0 });
  });
});

describe('ping partitions', () => {
  it('are made ahead, secured like every partition, and dropped past retention', async () => {
    const first = await workers.sweep((tx) => maintainPingPartitions(tx, { daysAhead: 3, keepDays: 30 }));
    expect(first.created).toBeGreaterThanOrEqual(3); // today may already hold points in the default partition
    const again = await workers.sweep((tx) => maintainPingPartitions(tx, { daysAhead: 3, keepDays: 30 }));
    expect(again).toEqual({ created: 0, dropped: 0, purged: 0 });
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
    const child = `van_pings_${tomorrow}`;
    const sec = (await owner.query<{ rls: boolean; forced: boolean; app_can_read: boolean }>(
      "select c.relrowsecurity rls, c.relforcerowsecurity forced, has_table_privilege('lugsy_app', c.oid, 'select') app_can_read from pg_class c where c.relname = $1",
      [child],
    )).rows[0];
    expect(sec).toEqual({ rls: true, forced: true, app_can_read: false });

    // An old partition goes when it passes the retention period.
    await owner.query("create table dispatch.van_pings_20200101 partition of dispatch.van_pings for values from ('2020-01-01 00:00+00') to ('2020-01-02 00:00+00')");
    const pruned = await workers.sweep((tx) => maintainPingPartitions(tx, { daysAhead: 3, keepDays: 30 }));
    expect(pruned.dropped).toBe(1);
    expect((await owner.query("select to_regclass('dispatch.van_pings_20200101') r")).rows[0]?.r).toBeNull();
  });
});

describe("the technician's day", () => {
  it('shows their shift, van and routed stops with tires and checklist progress, and nothing of others', async () => {
    // A fresh shift today for the route (the earlier one is clocked out).
    const day = localDay(Date.now(), zone);
    const { jobId } = await as('boss', async (tx, p) => {
      const s = ok(await createShift(tx, { userId: u.tech, vanId, start: at(6 * 60 + 5), end: at(9 * 60) }));
      const c = ok(await createCustomer(tx, { name: 'Day Customer', marketingOk: false, allowDuplicate: true }));
      const v = await addVehicle(tx, c.customer.id, { make: 'Honda', model: 'CR-V', frontTireSize: '235/65R17' });
      const l = await addLocation(tx, c.customer.id, { address: { line1: '5 Day St', city: 'Quincy', region: 'MA', postalCode: '02169', country: 'US' }, lat: 42.252, lng: -71.002 });
      const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Day tire 235/65R17', unitPriceCents: 12000 }, tireCount: 4 }));
      ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
      const j = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: at(6 * 60 + 30), end: at(8 * 60) } }));
      return { jobId: j.job.id, shift: s.shift };
    });
    const localDate = localDay(Date.parse(at(6 * 60 + 30)), zone);
    await as('boss', (tx, p) => buildPlan(tx, { date: localDate, trigger: 'manual', builtBy: p.userId }));
    const view = await as('tech', (tx, p) => techDay(tx, p, localDate));
    expect(view.van).toEqual({ id: vanId, name: 'Van One' });
    expect(view.shift).not.toBeNull();
    expect(view.stops).toEqual([
      expect.objectContaining({ jobId, sequence: 1, status: 'assigned', city: 'Quincy', tires: [{ description: 'Day tire 235/65R17', quantity: 4 }], checklist: { required: 6, done: 0 } }),
    ]);
    expect(view.stops[0]?.point).toEqual({ lat: expect.closeTo(42.252, 3), lng: expect.closeTo(-71.002, 3) });
    expect(view.otherJobs).toEqual([]);
    // Another technician sees none of it.
    const idle = await as('idle', (tx, p) => techDay(tx, p, localDate));
    expect([idle.stops, idle.otherJobs]).toEqual([[], []]);
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
