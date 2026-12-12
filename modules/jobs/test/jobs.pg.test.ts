/**
 * Jobs against real Postgres: booked from accepted quotes, assigned, worked by the assigned technician,
 * held, rescheduled, cancelled, and listed for the board. Status changes only through jobs.transition().
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createQuote, decideQuote } from '@lugsy/quote';
import { assignJob, createJob, getJob, listJobs, rescheduleJob, transitionJob } from '../src/public';
import type { TransitionRule } from '../src/domain/transitions';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), dispatch: randomUUID(), tech1: randomUUID(), tech2: randomUUID(), books: randomUUID(), outsider: randomUUID() };
const org = randomUUID();
const other = randomUUID();
type Who = keyof typeof u;

/** Runs work as a member of the organization, with their real principal. */
async function as<T>(who: Who, fn: (tx: Tx, p: Principal) => Promise<T>, orgId = org): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(`${who} has no access: ${s.access.reason}`);
    return fn(s.tx, s.access.principal);
  });
}
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const tomorrow = { start: hours(24), end: hours(26) };

beforeAll(async () => {
  await seedFixture(owner, {
    users: Object.entries(u).map(([name, id]) => ({ id, displayName: name })),
    organizations: [
      { id: org, name: 'Jobs Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Other Co', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.dispatch, roleKeys: ['dispatcher'] },
      { orgId: org, userId: u.tech1, roleKeys: ['technician'] },
      { orgId: org, userId: u.tech2, roleKeys: ['technician'] },
      { orgId: org, userId: u.books, roleKeys: ['bookkeeper'] },
      { orgId: other, userId: u.outsider, roleKeys: ['owner'] },
    ],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
  });
});

/** A customer with a vehicle and a location, and an accepted quote for them. */
async function acceptedQuote(opts: { withVehicle?: boolean } = {}) {
  return as('boss', async (tx) => {
    const c = await createCustomer(tx, { name: `Job Customer ${randomUUID().slice(0, 6)}`, marketingOk: false, allowDuplicate: true });
    if (!c.ok) throw new Error('customer');
    const customerId = c.customer.id;
    const vehicle = await addVehicle(tx, customerId, { make: 'Ford', model: 'F-150', frontTireSize: 'LT265/70R17' });
    const location = await addLocation(tx, customerId, {
      label: 'Home',
      address: { line1: '9 Elm St', city: 'Quincy', region: 'MA', postalCode: '02169', country: 'US' },
      lat: 42.25,
      lng: -71.0,
    });
    const q = await createQuote(tx, {
      customerId,
      ...(opts.withVehicle === false ? {} : { vehicleId: vehicle?.id }),
      tire: { description: 'BFGoodrich KO2 LT265/70R17', unitPriceCents: 21900 },
      tireCount: 4,
    });
    if (!q.ok) throw new Error(q.reason);
    const accepted = await decideQuote(tx, q.quote.id, 1, 'accepted');
    if (!accepted.ok) throw new Error('accept');
    return { quote: accepted.quote, customerId, vehicleId: vehicle?.id ?? '', locationId: location?.id ?? '' };
  });
}
async function bookedJob() {
  const a = await acceptedQuote();
  const r = await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: a.quote.id, locationId: a.locationId, window: tomorrow }));
  if (!r.ok) throw new Error(r.reason);
  return { ...a, job: r.job };
}
const events = async (jobId: string) =>
  (await owner.query("select event_type, payload from core.event_log where aggregate_id = $1 order by id", [jobId])).rows as Array<{ event_type: string; payload: Record<string, unknown> }>;

describe('booking jobs from quotes', () => {
  it('books an accepted quote: lines and total copied, status booked, events written', async () => {
    const { quote, job, customerId, vehicleId, locationId } = await bookedJob();
    expect(job).toMatchObject({ status: 'booked', customerId, vehicleId, locationId, quoteId: quote.id, totalCents: quote.totalCents, currency: 'USD', assignedUserId: null });
    expect(job.lines.map((l) => [l.code, l.description, l.totalCents])).toEqual(quote.lines.map((l) => [l.code, l.description, l.totalCents]));
    expect(job.window).toEqual({ start: tomorrow.start, end: tomorrow.end });
    const ev = await events(job.id);
    expect(ev.map((e) => e.event_type)).toEqual(['job.created', 'job.status_changed']);
    expect(ev[1]?.payload).toEqual({ from: 'draft', to: 'booked', version: 2, reason: {} });
    // A dispatcher can order tires, hold or cancel; assigning has its own endpoint.
    expect(job.nextStatuses.sort()).toEqual(['cancelled', 'on_hold', 'tires_ordered']);
  });

  it('refuses a quote that is not accepted, a second booking, and a bad location, vehicle or window', async () => {
    const a = await acceptedQuote();
    const open = await as('boss', async (tx) => {
      const q = await createQuote(tx, { customerId: a.customerId, tire: { description: 'Any tire here', unitPriceCents: 100 }, tireCount: 1 });
      if (!q.ok) throw new Error('q');
      return q.quote;
    });
    expect(await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: open.id, locationId: a.locationId, window: tomorrow }))).toEqual({ ok: false, reason: 'quote_not_accepted', status: 'open' });

    const first = await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: a.quote.id, locationId: a.locationId, window: tomorrow }));
    expect(first.ok).toBe(true);
    expect(await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: a.quote.id, locationId: a.locationId, window: tomorrow }))).toEqual({
      ok: false, reason: 'quote_already_booked', jobId: first.ok ? first.job.id : null,
    });

    const b = await acceptedQuote();
    expect(await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: b.quote.id, locationId: a.locationId, window: tomorrow }))).toEqual({ ok: false, reason: 'location_not_found' });
    expect(await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: b.quote.id, locationId: b.locationId, window: { start: hours(-5), end: hours(-3) } }))).toEqual({ ok: false, reason: 'window_in_past' });

    const noVehicle = await acceptedQuote({ withVehicle: false });
    expect(await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: noVehicle.quote.id, locationId: noVehicle.locationId, window: tomorrow }))).toEqual({ ok: false, reason: 'vehicle_required' });
    expect((await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: noVehicle.quote.id, locationId: noVehicle.locationId, vehicleId: noVehicle.vehicleId, window: tomorrow }))).ok).toBe(true);
  });

  it('books a quote once even when two dispatchers book it at the same moment', async () => {
    const a = await acceptedQuote();
    const results = await Promise.all(['dispatch', 'boss'].map((who) => as(who as Who, (tx, p) => createJob(tx, p, { quoteId: a.quote.id, locationId: a.locationId, window: tomorrow }))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ ok: false, reason: 'quote_already_booked' });
    expect((await owner.query('select count(*)::int n from jobs.jobs where quote_id = $1', [a.quote.id])).rows[0]?.n).toBe(1);
  });
});

describe('assigning and working jobs', () => {
  it('assigns a technician, reassigns, and refuses people who cannot do the work', async () => {
    const { job } = await bookedJob();
    const assigned = await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: job.version, userId: u.tech1 }));
    if (!assigned.ok) throw new Error(assigned.reason);
    expect(assigned.job).toMatchObject({ status: 'assigned', assignedUserId: u.tech1 });

    const re = await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: assigned.job.version, userId: u.tech2 }));
    if (!re.ok) throw new Error(re.reason);
    expect(re.job).toMatchObject({ status: 'assigned', assignedUserId: u.tech2 });

    expect(await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: re.job.version, userId: u.books }))).toEqual({ ok: false, reason: 'assignee_not_eligible' });
    expect(await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: re.job.version, userId: u.outsider }))).toEqual({ ok: false, reason: 'assignee_not_eligible' });
    expect(await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: 1, userId: u.tech1 }))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: re.job.version });

    const assignedEvents = (await events(job.id)).filter((e) => e.event_type === 'job.assigned').map((e) => [e.payload.userId, e.payload.previousUserId]);
    expect(assignedEvents).toEqual([[u.tech1, null], [u.tech2, u.tech1]]);
  });

  it('lets only the assigned technician move the job through the field steps', async () => {
    const { job } = await bookedJob();
    const a = await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: job.version, userId: u.tech2 }));
    if (!a.ok) throw new Error('assign');
    expect(await as('tech1', (tx, p) => transitionJob(tx, p, job.id, { to: 'en_route', version: a.job.version }))).toEqual({ ok: false, reason: 'not_assignee' });

    let current = (await as('tech2', (tx, p) => getJob(tx, p, job.id)))!;
    expect(current.nextStatuses).toEqual(['en_route']);
    for (const to of ['en_route', 'on_site', 'installed'] as const) {
      const r = await as('tech2', (tx, p) => transitionJob(tx, p, job.id, { to, version: current.version }));
      if (!r.ok) throw new Error(`${to}: ${r.reason}`);
      current = r.job;
    }
    expect(current.status).toBe('installed');
    expect(current.nextStatuses).toEqual([]); // paid comes from a captured payment
    expect(await as('boss', (tx, p) => transitionJob(tx, p, job.id, { to: 'paid', version: current.version }))).toMatchObject({ ok: false, reason: 'reserved' });

    const moves = (await events(job.id)).filter((e) => e.event_type === 'job.status_changed').map((e) => `${e.payload.from}->${e.payload.to}`);
    expect(moves).toEqual(['draft->booked', 'booked->assigned', 'assigned->en_route', 'en_route->on_site', 'on_site->installed']);
  });

  it('refuses a stale version and a move the lifecycle does not have', async () => {
    const { job } = await bookedJob();
    expect(await as('dispatch', (tx, p) => transitionJob(tx, p, job.id, { to: 'tires_ordered', version: 1 }))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: job.version });
    expect(await as('boss', (tx, p) => transitionJob(tx, p, job.id, { to: 'installed', version: job.version }))).toEqual({ ok: false, reason: 'not_allowed', from: 'booked', to: 'installed' });
  });
});

describe('holding, rescheduling and cancelling', () => {
  it('holds with a reason, then rescheduling puts the job back on the books in its new window', async () => {
    const { job } = await bookedJob();
    const held = await as('dispatch', (tx, p) => transitionJob(tx, p, job.id, { to: 'on_hold', version: job.version, reason: 'weather' }));
    if (!held.ok) throw new Error('hold');
    const later = { start: hours(48), end: hours(50) };
    const moved = await as('dispatch', (tx, p) => rescheduleJob(tx, p, job.id, { version: held.job.version, window: later }));
    if (!moved.ok) throw new Error(moved.reason);
    expect(moved.job).toMatchObject({ status: 'booked', window: later });
    const ev = await events(job.id);
    expect(ev.filter((e) => e.event_type === 'job.status_changed').slice(-3).map((e) => [e.payload.to, e.payload.reason])).toEqual([
      ['on_hold', { code: 'weather' }],
      ['rescheduled', { code: 'scheduling' }],
      ['booked', { code: 'scheduling' }],
    ]);
    expect(ev.at(-1)).toMatchObject({ event_type: 'job.rescheduled', payload: { windowStart: later.start, windowEnd: later.end, version: moved.job.version } });
  });

  it('keeps cancelling to people who manage jobs, and a cancelled job stays cancelled', async () => {
    const { job } = await bookedJob();
    const a = await as('dispatch', (tx, p) => assignJob(tx, p, job.id, { version: job.version, userId: u.tech1 }));
    if (!a.ok) throw new Error('assign');
    expect(await as('tech1', (tx, p) => transitionJob(tx, p, job.id, { to: 'cancelled', version: a.job.version, reason: 'customer_request' }))).toEqual({
      ok: false, reason: 'permission_denied', permission: 'jobs.manage',
    });
    const cancelled = await as('dispatch', (tx, p) => transitionJob(tx, p, job.id, { to: 'cancelled', version: a.job.version, reason: 'customer_request' }));
    if (!cancelled.ok) throw new Error('cancel');
    expect(cancelled.job.nextStatuses).toEqual([]);
    expect(await as('dispatch', (tx, p) => rescheduleJob(tx, p, job.id, { version: cancelled.job.version, window: tomorrow }))).toEqual({ ok: false, reason: 'not_reschedulable', status: 'cancelled' });
  });

  it('refuses any status change that skips jobs.transition()', async () => {
    const { job } = await bookedJob();
    await expect(as('boss', (tx) => tx.query("update jobs.jobs set status = 'installed' where id = $1", [job.id]))).rejects.toThrow(/jobs\.transition/);
  });
});

describe('the board', () => {
  it('lists by window, filters by status and assignee, and pages with a cursor', async () => {
    const made = [];
    for (let i = 0; i < 3; i++) {
      const a = await acceptedQuote();
      const r = await as('dispatch', (tx, p) => createJob(tx, p, { quoteId: a.quote.id, locationId: a.locationId, window: { start: hours(200 + i), end: hours(201 + i) } }));
      if (!r.ok) throw new Error(r.reason);
      made.push(r.job);
    }
    const range = { from: hours(199), to: hours(210) };
    const p1 = await as('dispatch', (tx, p) => listJobs(tx, p, { ...range, limit: 2 }));
    if (!p1.ok) throw new Error('list');
    expect(p1.items.map((j) => j.id)).toEqual([made[0]?.id, made[1]?.id]);
    const p2 = await as('dispatch', (tx, p) => listJobs(tx, p, { ...range, limit: 2, cursor: p1.nextCursor ?? undefined }));
    expect(p2.ok && p2.items.map((j) => j.id)).toEqual([made[2]?.id]);
    expect(await as('dispatch', (tx, p) => listJobs(tx, p, { limit: 2, cursor: 'not-a-cursor' }))).toEqual({ ok: false, reason: 'bad_cursor' });

    const target = made[1];
    if (!target) throw new Error('target');
    await as('dispatch', (tx, p) => assignJob(tx, p, target.id, { version: target.version, userId: u.tech1 }));
    const mine = await as('tech1', (tx, p) => listJobs(tx, p, { ...range, assignedTo: 'me', limit: 10 }));
    expect(mine.ok && mine.items.map((j) => j.id)).toEqual([target.id]);
    const assignedOnly = await as('dispatch', (tx, p) => listJobs(tx, p, { ...range, status: 'assigned', limit: 10 }));
    expect(assignedOnly.ok && assignedOnly.items.map((j) => j.id)).toEqual([target.id]);
    const unassigned = await as('dispatch', (tx, p) => listJobs(tx, p, { ...range, assignedTo: 'none', limit: 10 }));
    expect(unassigned.ok && unassigned.items.map((j) => j.id)).toEqual([made[0]?.id, made[2]?.id]);
  });

  it('keeps jobs inside their organization', async () => {
    const { job } = await bookedJob();
    expect(await as('outsider', (tx, p) => getJob(tx, p, job.id), other)).toBeNull();
    expect(await as('outsider', (tx, p) => transitionJob(tx, p, job.id, { to: 'cancelled', version: job.version, reason: 'other' }), other)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('agrees with the lifecycle the unit tests assume', async () => {
    const { rows } = await owner.query<{ from_status: string; to_status: string; permission: string }>('select from_status, to_status, permission from jobs.transitions');
    const db = new Set(rows.map((r) => `${r.from_status}>${r.to_status}:${r.permission}`));
    const assumed: TransitionRule[] = [
      { from: 'booked', to: 'tires_ordered', permission: 'supply.order' },
      { from: 'booked', to: 'assigned', permission: 'jobs.assign' },
      { from: 'assigned', to: 'en_route', permission: 'jobs.work' },
      { from: 'en_route', to: 'on_site', permission: 'jobs.work' },
      { from: 'on_site', to: 'installed', permission: 'jobs.work' },
      { from: 'installed', to: 'paid', permission: 'money.capture' },
      { from: 'assigned', to: 'on_hold', permission: 'jobs.manage' },
      { from: 'assigned', to: 'cancelled', permission: 'jobs.manage' },
    ];
    for (const r of assumed) expect(db.has(`${r.from}>${r.to}:${r.permission}`), `${r.from}>${r.to}`).toBe(true);
  });
});
