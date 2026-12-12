/**
 * Dispatch against real Postgres: vans, shifts the database keeps from overlapping, assignments that
 * must fit a shift and never double-book a technician, and technicians seeing only their own customers.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer, eraseCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createJob, getJob, getJobSite, transitionJob } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import {
  assignTechnician,
  bookableWindows,
  cancelShift,
  candidatesFor,
  clock,
  createShift,
  createVan,
  holdWindow,
  listShifts,
  localDay,
  releaseHold,
  rescheduleWithCapacity,
  takeHoldForJob,
  updateShift,
  updateVan,
  windowGrid,
} from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), dispatch: randomUUID(), tech1: randomUUID(), tech2: randomUUID(), tech3: randomUUID(), books: randomUUID() };
const org = randomUUID();
type Who = keyof typeof u;
async function as<T>(who: Who, fn: (tx: Tx, p: Principal) => Promise<T>): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(`${who}: ${s.access.reason}`);
    return fn(s.tx, s.access.principal);
  });
}
// Times are relative to a day far ahead, so shifts never collide with other runs' data.
const base = Date.now() + 30 * 86_400_000;
const at = (h: number) => new Date(base + h * 3_600_000).toISOString();
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};

beforeAll(async () => {
  await seedFixture(owner, {
    users: Object.entries(u).map(([name, id]) => ({ id, displayName: name })),
    organizations: [{ id: org, name: 'Dispatch Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.dispatch, roleKeys: ['dispatcher'] },
      { orgId: org, userId: u.tech1, roleKeys: ['technician'] },
      { orgId: org, userId: u.tech2, roleKeys: ['technician'] },
      { orgId: org, userId: u.tech3, roleKeys: ['technician'] },
      { orgId: org, userId: u.books, roleKeys: ['bookkeeper'] },
    ],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
  });
});

async function bookedJob(window: { start: string; end: string }) {
  return as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Dispatch Customer', phone: '+16175550188', marketingOk: false, allowDuplicate: true }));
    const v = await addVehicle(tx, c.customer.id, { make: 'Kia', model: 'Sorento', plate: 'TIRE1', frontTireSize: '235/60R18' });
    const l = await addLocation(tx, c.customer.id, { label: 'Office', address: { line1: '1 Pier Rd', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.36, lng: -71.05, siteNotes: 'Lot B' });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Yokohama Geolandar 235/60R18', unitPriceCents: 17500 }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    return { job: ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window })).job, customerId: c.customer.id };
  });
}

let van1 = '';
let van2 = '';

describe('vans', () => {
  it('adds vans with equipment and a home, and updates them with their version', async () => {
    const v = await as('boss', (tx) => createVan(tx, { name: 'Van 1', capabilities: { maxRimIn: 22, tpmsTool: true }, home: { lat: 42.35, lng: -71.06 } }));
    expect(v).toMatchObject({ name: 'Van 1', capabilities: { maxRimIn: 22, tpmsTool: true }, home: { lat: 42.35, lng: -71.06 }, status: 'active', version: 1 });
    van1 = v.id;
    van2 = (await as('boss', (tx) => createVan(tx, { name: 'Van 2', capabilities: {} }))).id;
    const retiredVan = (await as('boss', (tx) => createVan(tx, { name: 'Old Van', capabilities: {} }))).id;
    const r = await as('boss', (tx) => updateVan(tx, retiredVan, { version: 1, status: 'retired', home: null }));
    expect(r.ok && r.van).toMatchObject({ status: 'retired', home: null, version: 2 });
    expect(await as('boss', (tx) => updateVan(tx, retiredVan, { version: 1, name: 'x' }))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 2 });
    expect(await as('dispatch', (tx) => createShift(tx, { userId: u.tech3, vanId: retiredVan, start: at(0), end: at(8) }))).toEqual({ ok: false, reason: 'van_not_available' });
  });
});

describe('shifts', () => {
  it('refuses overlapping shifts for a technician, double-booked vans, and people who cannot do field work', async () => {
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech1, vanId: van1, start: at(8), end: at(17) })));
    expect(await as('dispatch', (tx) => createShift(tx, { userId: u.tech1, start: at(16), end: at(20) }))).toEqual({ ok: false, reason: 'overlapping_shift' });
    expect(await as('dispatch', (tx) => createShift(tx, { userId: u.tech2, vanId: van1, start: at(12), end: at(18) }))).toEqual({ ok: false, reason: 'van_busy' });
    expect(await as('dispatch', (tx) => createShift(tx, { userId: u.books, start: at(8), end: at(17) }))).toEqual({ ok: false, reason: 'not_eligible' });
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech2, vanId: van2, start: at(8), end: at(17) })));
  });

  it('keeps a van in service while upcoming shifts use it', async () => {
    const v = await as('boss', (tx) => createVan(tx, { name: 'Busy Van', capabilities: {} }));
    const s = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech3, vanId: v.id, start: at(200), end: at(208) })));
    expect(await as('boss', (tx) => updateVan(tx, v.id, { version: 1, status: 'maintenance' }))).toEqual({ ok: false, reason: 'van_has_shifts', shiftIds: [s.shift.id] });
    ok(await as('dispatch', (tx) => cancelShift(tx, s.shift.id, 1)));
    expect((await as('boss', (tx) => updateVan(tx, v.id, { version: 1, status: 'maintenance' }))).ok).toBe(true);
  });

  it('lets the database settle two overlapping shifts created at the same moment', async () => {
    const results = await Promise.all([at(100), at(101)].map((start) => as('dispatch', (tx) => createShift(tx, { userId: u.tech3, start, end: at(106) }))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: 'overlapping_shift' });
  });

  it('shows technicians only their own shifts', async () => {
    const mine = await as('tech1', (tx, p) => listShifts(tx, p, { from: at(0), to: at(24), userId: u.tech2 }));
    expect(new Set(mine.map((s) => s.userId))).toEqual(new Set([u.tech1]));
    const all = await as('dispatch', (tx, p) => listShifts(tx, p, { from: at(0), to: at(24) }));
    expect(new Set(all.map((s) => s.userId))).toEqual(new Set([u.tech1, u.tech2]));
  });
});

describe('capacity-checked assignment', () => {
  it('assigns only inside a shift, takes the shift’s van, and never double-books', async () => {
    const outside = await bookedJob({ start: at(18), end: at(20) });
    expect(await as('dispatch', (tx, p) => assignTechnician(tx, p, outside.job.id, { version: outside.job.version, userId: u.tech1 }))).toEqual({ ok: false, reason: 'no_shift' });

    const first = await bookedJob({ start: at(9), end: at(11) });
    const assigned = ok(await as('dispatch', (tx, p) => assignTechnician(tx, p, first.job.id, { version: first.job.version, userId: u.tech1 })));
    expect(assigned.job).toMatchObject({ status: 'assigned', assignedUserId: u.tech1 });
    expect((await owner.query('select assigned_van_id from jobs.jobs where id = $1', [first.job.id])).rows[0]?.assigned_van_id).toBe(van1);
    const ev = (await owner.query("select payload from core.event_log where aggregate_id = $1 and event_type = 'job.assigned'", [first.job.id])).rows[0];
    expect(ev?.payload).toMatchObject({ userId: u.tech1, vanId: van1 });

    const clash = await bookedJob({ start: at(10), end: at(12) });
    expect(await as('dispatch', (tx, p) => assignTechnician(tx, p, clash.job.id, { version: clash.job.version, userId: u.tech1 }))).toMatchObject({ ok: false, reason: 'busy', jobIds: [first.job.id], vanId: van1 });
    const nextSlot = await bookedJob({ start: at(11), end: at(13) });
    expect((await as('dispatch', (tx, p) => assignTechnician(tx, p, nextSlot.job.id, { version: nextSlot.job.version, userId: u.tech1 }))).ok).toBe(true);
    expect(await as('dispatch', (tx, p) => assignTechnician(tx, p, clash.job.id, { version: clash.job.version, userId: u.books }))).toEqual({ ok: false, reason: 'assignee_not_eligible' });
  });

  it('assigns one of two overlapping jobs when two dispatchers give the same technician both at once', async () => {
    const a = await bookedJob({ start: at(14), end: at(16) });
    const b = await bookedJob({ start: at(15), end: at(17) });
    const results = await Promise.all([
      as('dispatch', (tx, p) => assignTechnician(tx, p, a.job.id, { version: a.job.version, userId: u.tech2 })),
      as('boss', (tx, p) => assignTechnician(tx, p, b.job.id, { version: b.job.version, userId: u.tech2 })),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ ok: false, reason: 'busy' });
  });

  it('reschedules only into a window the technician can take, or hands the job to someone who can', async () => {
    const shiftT3 = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech3, start: at(30), end: at(38) })));
    const shiftT1 = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech1, vanId: van1, start: at(30), end: at(38) })));
    expect(shiftT1.shift.vanId).toBe(van1);
    const { job } = await bookedJob({ start: at(31), end: at(33) });
    const a = ok(await as('dispatch', (tx, p) => assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech3 })));

    expect(await as('dispatch', (tx, p) => rescheduleWithCapacity(tx, p, job.id, { version: a.job.version, window: { start: at(40), end: at(42) } }))).toEqual({ ok: false, reason: 'no_shift' });
    const moved = ok(await as('dispatch', (tx, p) => rescheduleWithCapacity(tx, p, job.id, { version: a.job.version, window: { start: at(34), end: at(36) }, assignTo: u.tech1 })));
    expect(moved.job).toMatchObject({ status: 'assigned', assignedUserId: u.tech1, window: { start: at(34), end: at(36) } });
    expect((await owner.query('select assigned_van_id from jobs.jobs where id = $1', [job.id])).rows[0]?.assigned_van_id).toBe(van1);

    // A held job comes back assigned to its technician when it is rescheduled into their shift.
    const held = ok(await as('dispatch', (tx, p) => transitionJob(tx, p, job.id, { to: 'on_hold', version: moved.job.version, reason: 'weather' })));
    const back = ok(await as('dispatch', (tx, p) => rescheduleWithCapacity(tx, p, job.id, { version: held.job.version, window: { start: at(36), end: at(37) } })));
    expect(back.job).toMatchObject({ status: 'assigned', assignedUserId: u.tech1 });
    expect(shiftT3.shift.userId).toBe(u.tech3);
  });

  it('will not cancel a shift with jobs in it, and a cancelled shift no longer covers anything', async () => {
    const s = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech2, start: at(50), end: at(58) })));
    const { job } = await bookedJob({ start: at(51), end: at(53) });
    const a = ok(await as('dispatch', (tx, p) => assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech2 })));
    expect(await as('dispatch', (tx) => cancelShift(tx, s.shift.id, 1))).toEqual({ ok: false, reason: 'has_jobs', jobIds: [job.id] });
    ok(await as('dispatch', (tx, p) => transitionJob(tx, p, job.id, { to: 'cancelled', version: a.job.version, reason: 'customer_request' })));
    const cancelled = ok(await as('dispatch', (tx) => cancelShift(tx, s.shift.id, 1)));
    expect(cancelled.shift.cancelledAt).not.toBeNull();
    const other = await bookedJob({ start: at(54), end: at(55) });
    expect(await as('dispatch', (tx, p) => assignTechnician(tx, p, other.job.id, { version: other.job.version, userId: u.tech2 }))).toEqual({ ok: false, reason: 'no_shift' });
  });
});

describe('clocking in and out', () => {
  it('lets technicians clock their own shift in and out, once each, and not days ahead', async () => {
    const future = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech3, start: at(60), end: at(68) })));
    expect(await as('tech3', (tx, p) => clock(tx, p, future.shift.id, 1, 'in'))).toEqual({ ok: false, reason: 'outside_shift_window' });

    const now = Date.now();
    const s = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech3, start: new Date(now - 3_600_000).toISOString(), end: new Date(now + 7 * 3_600_000).toISOString() })));
    expect(await as('tech1', (tx, p) => clock(tx, p, s.shift.id, 1, 'in'))).toEqual({ ok: false, reason: 'not_your_shift' });
    expect(await as('tech3', (tx, p) => clock(tx, p, s.shift.id, 1, 'out'))).toEqual({ ok: false, reason: 'not_clocked_in' });
    const inn = ok(await as('tech3', (tx, p) => clock(tx, p, s.shift.id, 1, 'in')));
    expect(inn.shift.clockInAt).not.toBeNull();
    expect(await as('tech3', (tx, p) => clock(tx, p, s.shift.id, inn.shift.version, 'in'))).toEqual({ ok: false, reason: 'already_clocked_in' });
    const out = ok(await as('tech3', (tx, p) => clock(tx, p, s.shift.id, inn.shift.version, 'out')));
    expect(out.shift.clockOutAt).not.toBeNull();
  });
});

describe('wheel size and shift edits', () => {
  it('refuses a van that cannot handle the wheels, and accepts once the shift has a van that can', async () => {
    const small = await as('boss', (tx) => createVan(tx, { name: 'Small Van', capabilities: { maxRimIn: 17 } }));
    const shift = ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech2, vanId: small.id, start: at(110), end: at(118) })));
    const { job } = await bookedJob({ start: at(112), end: at(113) }); // the vehicle runs 235/60R18
    expect(await as('dispatch', (tx, p) => assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech2 }))).toEqual({
      ok: false, reason: 'van_cannot_handle', shiftId: shift.shift.id, vanId: small.id, maxRimIn: 17, rimInches: 18,
    });

    const bigger = ok(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: 1, vanId: van1 })));
    expect(bigger.shift.vanId).toBe(van1);
    const a = ok(await as('dispatch', (tx, p) => assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech2 })));
    expect((await owner.query('select assigned_van_id from jobs.jobs where id = $1', [job.id])).rows[0]?.assigned_van_id).toBe(van1);

    // Back to the small van would strand the job; to no van moves the job with it.
    expect(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: bigger.shift.version, vanId: small.id }))).toEqual({ ok: false, reason: 'van_cannot_handle', jobIds: [job.id] });
    const noVan = ok(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: bigger.shift.version, vanId: null })));
    expect((await owner.query('select assigned_van_id from jobs.jobs where id = $1', [job.id])).rows[0]?.assigned_van_id).toBeNull();
    const moved = (await owner.query("select payload from core.event_log where aggregate_id = $1 and event_type = 'job.assigned' order by id", [job.id])).rows.map((r) => r.payload);
    expect(moved.at(-1)).toMatchObject({ userId: u.tech2, previousUserId: u.tech2, vanId: null });
    expect(a.job.assignedUserId).toBe(u.tech2);

    // Times: extending is fine; shortening past a job is refused; overlapping another shift is refused.
    const longer = ok(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: noVan.shift.version, end: at(120) })));
    expect(longer.shift.end).toBe(at(120));
    expect(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: longer.shift.version, start: at(112.5) }))).toEqual({ ok: false, reason: 'jobs_outside', jobIds: [job.id] });
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech2, start: at(121), end: at(125) })));
    expect(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: longer.shift.version, end: at(122) }))).toEqual({ ok: false, reason: 'overlapping_shift' });
    expect(await as('dispatch', (tx, p) => updateShift(tx, p, shift.shift.id, { version: longer.shift.version, end: at(140) }))).toEqual({ ok: false, reason: 'invalid_window' });
  });

  it('lists who could take a job, and why the others cannot', async () => {
    const small = await as('boss', (tx) => createVan(tx, { name: 'Compact Van', capabilities: { maxRimIn: 16 } }));
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech1, start: at(130), end: at(138) })));
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech2, start: at(130), end: at(138) })));
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech3, vanId: small.id, start: at(130), end: at(138) })));
    const other = await bookedJob({ start: at(131), end: at(132) });
    ok(await as('dispatch', (tx, p) => assignTechnician(tx, p, other.job.id, { version: other.job.version, userId: u.tech2 })));
    const { job } = await bookedJob({ start: at(131.5), end: at(132.5) });

    const list = await as('dispatch', (tx, p) => candidatesFor(tx, p, job.id));
    const byUser = new Map((list ?? []).map((c) => [c.userId, c]));
    expect(list?.[0]).toMatchObject({ userId: u.tech1, available: true, reason: null, current: false });
    expect(byUser.get(u.tech2)).toMatchObject({ available: false, reason: 'busy', busyWith: [other.job.id] });
    expect(byUser.get(u.tech3)).toMatchObject({ available: false, reason: 'van_cannot_handle', vanId: small.id });
    expect(byUser.has(u.books)).toBe(false); // bookkeepers do no field work
    expect(await as('dispatch', (tx, p) => candidatesFor(tx, p, randomUUID()))).toBeNull();
  });
});

describe('technicians see only their own customers', () => {
  it('no longer gives technicians customer browsing', async () => {
    const perms = await as('tech1', async (_tx, p) => [...p.permissions]);
    expect(perms).not.toContain('customers.read');
  });

  it('shows the assigned technician who and where while the job is active, and no one else', async () => {
    ok(await as('dispatch', (tx) => createShift(tx, { userId: u.tech1, start: at(70), end: at(78) })));
    const { job, customerId } = await bookedJob({ start: at(71), end: at(72) });
    expect(await as('tech1', (tx, p) => getJobSite(tx, p, job.id))).toEqual({ ok: false, reason: 'not_assignee' });
    const a = ok(await as('dispatch', (tx, p) => assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech1 })));

    const site = ok(await as('tech1', (tx, p) => getJobSite(tx, p, job.id))).site;
    expect(site.customer).toEqual({ id: customerId, name: 'Dispatch Customer', phone: '+16175550188', erased: false });
    expect(site.vehicle).toMatchObject({ make: 'Kia', plate: 'TIRE1', frontTireSize: '235/60R18' });
    expect(site.location).toMatchObject({ label: 'Office', siteNotes: 'Lot B', address: { line1: '1 Pier Rd' } });
    expect(await as('tech2', (tx, p) => getJobSite(tx, p, job.id))).toEqual({ ok: false, reason: 'not_assignee' });

    ok(await as('dispatch', (tx, p) => transitionJob(tx, p, job.id, { to: 'cancelled', version: a.job.version, reason: 'customer_request' })));
    expect(await as('tech1', (tx, p) => getJobSite(tx, p, job.id))).toEqual({ ok: false, reason: 'not_active' });
    expect((await as('dispatch', (tx, p) => getJobSite(tx, p, job.id))).ok).toBe(true);
  });

  it('shows an erased customer as erased, with no contact, plate or address', async () => {
    const { job, customerId } = await bookedJob({ start: at(90), end: at(91) });
    await as('boss', (tx) => eraseCustomer(tx, customerId));
    const site = ok(await as('dispatch', (tx, p) => getJobSite(tx, p, job.id))).site;
    expect(site).toMatchObject({ customer: { name: 'Erased customer', phone: null, erased: true }, location: null });
    expect(site.vehicle?.plate).toBeNull();
    expect((await as('dispatch', (tx, p) => getJob(tx, p, job.id)))?.status).toBe('booked');
  });
});

describe('online booking holds', () => {
  const holdOrg = randomUUID();
  const tech = randomUUID();
  const zone = 'America/New_York';
  const settings = { windowMinutes: 120, jobsPerWindow: 1, leadMinutes: 60, horizonDays: 40, holdMinutes: 15, timeZone: zone };
  const sys = <T>(fn: (tx: Tx) => Promise<T>) => tenancy.forSystem({ orgId: holdOrg, correlationId: randomUUID() }, fn);
  let windows: Array<{ start: string; end: string }> = [];
  let day = '';

  beforeAll(async () => {
    await seedFixture(owner, {
      users: [{ id: tech, displayName: 'Hold Tech' }],
      organizations: [{ id: holdOrg, name: 'Hold Co', kind: 'fleet_operator', planKey: 'fleet' }],
      memberships: [{ orgId: holdOrg, userId: tech, roleKeys: ['technician'] }],
    });
    day = localDay(Date.now() + 25 * 86_400_000, zone);
    windows = windowGrid(day, 1, 120, zone).slice(4, 6).map((w) => ({ start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString() }));
    ok(await sys((tx) => createShift(tx, { userId: tech, start: windows[0]?.start ?? '', end: windows[1]?.end ?? '' })));
  });

  it('lets exactly one of two customers take the last place in a window', async () => {
    const [a, b] = await Promise.all([sys((tx) => holdWindow(tx, settings, windows[0] as never, null)), sys((tx) => holdWindow(tx, settings, windows[0] as never, null))]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => !r.ok)).toEqual({ ok: false, reason: 'window_full' });
    expect(await sys((tx) => bookableWindows(tx, settings, { firstDay: day, days: 1, rim: null }))).toEqual([windows[1]]);
  });

  it('gives a released hold back, refuses windows not on the grid or too far ahead, and counts only vans that fit', async () => {
    const held = await sys((tx) => holdWindow(tx, settings, windows[1] as never, null));
    if (!held.ok) throw new Error('expected a hold');
    expect(await sys((tx) => bookableWindows(tx, settings, { firstDay: day, days: 1, rim: null }))).toEqual([]);
    await sys((tx) => releaseHold(tx, held.holdId));
    expect(await sys((tx) => bookableWindows(tx, settings, { firstDay: day, days: 1, rim: null }))).toEqual([windows[1]]);
    const shifted = { start: new Date(Date.parse(windows[1]?.start ?? '') + 1_800_000).toISOString(), end: new Date(Date.parse(windows[1]?.end ?? '') + 1_800_000).toISOString() };
    expect(await sys((tx) => holdWindow(tx, settings, shifted, null))).toEqual({ ok: false, reason: 'not_offered' });
    expect(await sys((tx) => holdWindow(tx, { ...settings, horizonDays: 7 }, windows[1] as never, null))).toEqual({ ok: false, reason: 'not_offered' });
    const van = await sys((tx) => createVan(tx, { name: 'Small Van', capabilities: { maxRimIn: 18 } }));
    await owner.query('update dispatch.shifts set van_id = $1 where user_id = $2', [van.id, tech]);
    expect(await sys((tx) => bookableWindows(tx, settings, { firstDay: day, days: 1, rim: 20 }))).toEqual([]);
    expect(await sys((tx) => bookableWindows(tx, settings, { firstDay: day, days: 1, rim: 17 }))).toEqual([windows[1]]);
  });

  it('turns a live hold into a job’s place, and an expired one only if the window still has room', async () => {
    const held = await sys((tx) => holdWindow(tx, settings, windows[1] as never, null));
    if (!held.ok) throw new Error('expected a hold');
    await owner.query("update dispatch.holds set created_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' where id = $1", [held.holdId]);
    const rival = await sys((tx) => holdWindow(tx, settings, windows[1] as never, null));
    expect(rival.ok).toBe(true);
    expect(await sys((tx) => takeHoldForJob(tx, settings, held.holdId))).toEqual({ ok: false, reason: 'window_full' });
    if (rival.ok) {
      expect(await sys((tx) => takeHoldForJob(tx, settings, rival.holdId))).toEqual({ ok: true });
      expect(await sys((tx) => takeHoldForJob(tx, settings, rival.holdId))).toEqual({ ok: false, reason: 'already_taken' });
    }
  });
});
