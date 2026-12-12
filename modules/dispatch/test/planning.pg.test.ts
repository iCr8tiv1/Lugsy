/**
 * Route plans and the dispatch board against real Postgres.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createJob, getJob, transitionJob } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import { assignPlannedJob, boardFor, buildPlan, createShift, createVan, localDay, nextDay, planTomorrowIfDue, setDispatchSettings, windowGrid } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), north: randomUUID(), south: randomUUID() };
const org = randomUUID();
const zone = 'America/New_York';
async function as<T>(fn: (tx: Tx, p: Principal) => Promise<T>, who: keyof typeof u = 'boss'): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const places = {
  medford: { lat: 42.418, lng: -71.106 }, revere: { lat: 42.408, lng: -71.012 }, quincy: { lat: 42.252, lng: -71.002 }, braintree: { lat: 42.222, lng: -71.0 },
};
let day = '';
let grid: Array<{ start: number; end: number }> = [];
const win = (i: number) => ({ start: new Date(grid[i]?.start ?? 0).toISOString(), end: new Date(grid[i]?.end ?? 0).toISOString() });

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Plan Boss' }, { id: u.north, displayName: 'Nora North' }, { id: u.south, displayName: 'Sam South' }],
    organizations: [{ id: org, name: 'Plan Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: u.boss, roleKeys: ['owner'] }, { orgId: org, userId: u.north, roleKeys: ['technician'] }, { orgId: org, userId: u.south, roleKeys: ['technician'] }],
  });
  day = localDay(Date.now() + 5 * 86_400_000, zone);
  grid = windowGrid(day, 1, 120, zone).slice(4, 8); // 8–10, 10–12, 12–14, 14–16
  await as(async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    const vanN = await createVan(tx, { name: 'North Van', capabilities: { maxRimIn: 22 }, home: places.medford });
    const vanS = await createVan(tx, { name: 'South Van', capabilities: { maxRimIn: 22 }, home: places.quincy });
    ok(await createShift(tx, { userId: u.north, vanId: vanN.id, start: win(0).start, end: win(3).end }));
    ok(await createShift(tx, { userId: u.south, vanId: vanS.id, start: win(0).start, end: win(3).end }));
  });
});

async function book(where: keyof typeof places, w: number): Promise<string> {
  return as(async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Plan Customer', marketingOk: false, allowDuplicate: true }));
    const v = await addVehicle(tx, c.customer.id, { make: 'Ford', model: 'Escape', frontTireSize: '225/65R17' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '1 Route Rd', city: where[0]?.toUpperCase() + where.slice(1), region: 'MA', postalCode: '02100', country: 'US' }, ...places[where] });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Test tire', unitPriceCents: 10000 }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    return ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: win(w) })).job.id;
  });
}

describe('building a day’s routes', () => {
  const jobs: Record<string, string> = {};

  it('splits the day between vans by where the jobs are, assigns them, and shows it on the board', async () => {
    jobs.medford = await book('medford', 0);
    jobs.quincy = await book('quincy', 0);
    jobs.revere = await book('revere', 1);
    jobs.braintree = await book('braintree', 1);
    // One job is waiting for its tires: it is routed but not assigned yet.
    const waiting = await as((tx, p) => getJob(tx, p, jobs.braintree ?? ''));
    ok(await as((tx, p) => transitionJob(tx, p, jobs.braintree ?? '', { to: 'tires_ordered', version: waiting?.version ?? 0 })));

    await as((tx, p) => buildPlan(tx, { date: day, trigger: 'manual', builtBy: p.userId }));
    const board = await as((tx) => boardFor(tx, day));
    expect(board.plan).toMatchObject({ number: 1, trigger: 'manual', assignedCount: 3 });
    const byTech = Object.fromEntries(board.routes.map((r) => [r.technician.name, r.stops.map((s) => s.jobId)]));
    expect(byTech).toEqual({ 'Nora North': [jobs.medford, jobs.revere], 'Sam South': [jobs.quincy, jobs.braintree] });
    const south = board.routes.find((r) => r.technician.name === 'Sam South');
    expect(south?.van?.name).toBe('South Van');
    expect(south?.stops.map((s) => [s.status, s.waitingForTires, s.city])).toEqual([['assigned', false, 'Quincy'], ['tires_ordered', true, 'Braintree']]);
    for (const r of board.routes) for (const s of r.stops) expect(Date.parse(s.eta) <= Date.parse(s.window.end) && Date.parse(s.eta) >= Date.parse(s.window.start)).toBe(true);
    expect([board.unplaced, board.notPlanned]).toEqual([[], []]);
    expect((await as((tx, p) => getJob(tx, p, jobs.medford ?? '')))?.assignedUserId).toBe(u.north);
  });

  it('assigns a routed job when its tires arrive', async () => {
    const job = await as((tx, p) => getJob(tx, p, jobs.braintree ?? ''));
    ok(await as((tx, p) => transitionJob(tx, p, jobs.braintree ?? '', { to: 'tires_received', version: job?.version ?? 0 })));
    expect(await as((tx) => assignPlannedJob(tx, jobs.braintree ?? ''))).toBe(true);
    expect((await as((tx, p) => getJob(tx, p, jobs.braintree ?? '')))?.assignedUserId).toBe(u.south);
  });

  it('shows jobs booked after the plan as not planned, and a rebuild routes them and supersedes the old plan', async () => {
    jobs.late = await book('revere', 3);
    const before = await as((tx) => boardFor(tx, day));
    expect(before.notPlanned.map((j) => j.jobId)).toEqual([jobs.late]);
    await as((tx, p) => buildPlan(tx, { date: day, trigger: 'manual', builtBy: p.userId }));
    const after = await as((tx) => boardFor(tx, day));
    expect(after.plan?.number).toBe(2);
    expect(after.notPlanned).toEqual([]);
    expect(after.routes.find((r) => r.technician.name === 'Nora North')?.stops.map((s) => s.jobId)).toEqual([jobs.medford, jobs.revere, jobs.late]);
    expect((await owner.query("select count(*)::int n from dispatch.plans where org_id = $1 and service_date = $2 and status = 'current'", [org, day])).rows[0]?.n).toBe(1);
    // Assigned jobs stayed with their technicians.
    expect(after.routes.find((r) => r.technician.name === 'Sam South')?.stops.map((s) => s.jobId)).toEqual([jobs.quincy, jobs.braintree]);
  });

  it('says why a job cannot be placed', async () => {
    const other = localDay(Date.now() + 6 * 86_400_000, zone);
    const otherGrid = windowGrid(other, 1, 120, zone);
    const lonely = await as(async (tx, p) => {
      const c = ok(await createCustomer(tx, { name: 'No Shift Customer', marketingOk: false, allowDuplicate: true }));
      const v = await addVehicle(tx, c.customer.id, { make: 'Ford', model: 'F-150', frontTireSize: '275/55R20' });
      const l = await addLocation(tx, c.customer.id, { address: { line1: '9 Far Rd', city: 'Quincy', region: 'MA', postalCode: '02169', country: 'US' }, ...places.quincy });
      const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Truck tire', unitPriceCents: 20000 }, tireCount: 4 }));
      ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
      const w = otherGrid[5] as { start: number; end: number };
      return ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString() } })).job.id;
    });
    await as((tx, p) => buildPlan(tx, { date: other, trigger: 'manual', builtBy: p.userId }));
    const board = await as((tx) => boardFor(tx, other));
    expect(board.unplaced).toEqual([expect.objectContaining({ jobId: lonely, reason: 'no_shift' })]);
    expect(board.routes).toEqual([]);
  });
});

describe('planning on a schedule', () => {
  it('builds tomorrow once its planning time has passed, only when switched on, and never twice', async () => {
    const tomorrow = nextDay(localDay(Date.now(), zone));
    ok(await as((tx) => setDispatchSettings(tx, { averageSpeedKmh: 40, roadFactor: 1.35, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5, autoPlan: false, planAt: '00:00', autoAssign: true })));
    expect(await as((tx) => planTomorrowIfDue(tx))).toBeNull();
    expect(await as((tx) => setDispatchSettings(tx, { averageSpeedKmh: 40, roadFactor: 1.35, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5, autoPlan: true, planAt: '00:00', autoAssign: true }))).toEqual({ ok: false, reason: 'version_required' });
    ok(await as((tx) => setDispatchSettings(tx, { averageSpeedKmh: 40, roadFactor: 1.35, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5, autoPlan: true, planAt: '00:00', autoAssign: true, version: 1 })));
    const planId = await as((tx) => planTomorrowIfDue(tx));
    expect(planId).toEqual(expect.any(String));
    expect(await as((tx) => planTomorrowIfDue(tx))).toBeNull();
    const board = await as((tx) => boardFor(tx, tomorrow));
    expect(board.plan).toMatchObject({ id: planId, trigger: 'scheduled' });
  });
});
