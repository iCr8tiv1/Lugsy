/**
 * Scheduled route planning and planned assignment in the workers.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { boardFor, createShift, createVan, localDay, nextDay, setDispatchSettings, windowGrid } from '@lugsy/dispatch';
import { createJob, getJob, transitionJob } from '@lugsy/jobs';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { memoryStorage } from '@lugsy/storage-adapter';
import { createQuote, decideQuote } from '@lugsy/quote';
import { buildConsumers } from '../src/consumers';
import { relayOnce } from '../src/relay';
import { sweepPlanning } from '../src/retention';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
const consumers = buildConsumers({ payments: createTestPaymentsProvider({ webhookSecret: 'whsec_planning_worker1' }).provider, distributors: {}, storage: memoryStorage() });

const boss = randomUUID();
const tech = randomUUID();
const org = randomUUID();
const zone = 'America/New_York';
async function as<T>(fn: (tx: Tx, p: Principal) => Promise<T>): Promise<T> {
  return tenancy.forOrg({ userId: boss, orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const tomorrow = nextDay(localDay(Date.now(), zone));
const grid = windowGrid(tomorrow, 1, 120, zone).slice(4, 8);
const win = (i: number) => ({ start: new Date(grid[i]?.start ?? 0).toISOString(), end: new Date(grid[i]?.end ?? 0).toISOString() });

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: boss, displayName: 'Night Boss' }, { id: tech, displayName: 'Night Tech' }],
    organizations: [{ id: org, name: 'Night Plan Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: boss, roleKeys: ['owner'] }, { orgId: org, userId: tech, roleKeys: ['technician'] }],
  });
  await as(async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
    await setDispatchSettings(tx, { averageSpeedKmh: 40, roadFactor: 1.35, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5, autoPlan: true, planAt: '00:00', autoAssign: true });
    const van = await createVan(tx, { name: 'Night Van', capabilities: {}, home: { lat: 42.36, lng: -71.06 } });
    const s = await createShift(tx, { userId: tech, vanId: van.id, start: win(0).start, end: win(3).end });
    if (!s.ok) throw new Error(JSON.stringify(s));
  });
});
beforeEach(() => owner.query('delete from core.outbox'));

async function book(w: number): Promise<string> {
  return as(async (tx, p) => {
    const c = await createCustomer(tx, { name: 'Night Customer', marketingOk: false, allowDuplicate: true });
    if (!c.ok) throw new Error('customer');
    const v = await addVehicle(tx, c.customer.id, { make: 'Mazda', model: 'CX-5', frontTireSize: '225/55R19' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '4 Night St', city: 'Cambridge', region: 'MA', postalCode: '02139', country: 'US' }, lat: 42.37, lng: -71.11 });
    const q = await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Night tire', unitPriceCents: 12000 }, tireCount: 4 });
    if (!q.ok) throw new Error('quote');
    await decideQuote(tx, q.quote.id, 1, 'accepted');
    const j = await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: win(w) });
    if (!j.ok) throw new Error('job');
    return j.job.id;
  });
}

describe('planning in the workers', () => {
  it('builds tomorrow’s routes on schedule for organizations with shifts, once', async () => {
    const ready = await book(0);
    const waiting = await book(1);
    const job = await as((tx, p) => getJob(tx, p, waiting));
    await as((tx, p) => transitionJob(tx, p, waiting, { to: 'tires_ordered', version: job?.version ?? 0 }));

    expect(await sweepPlanning(db)).toBeGreaterThanOrEqual(1);
    const board = await as((tx) => boardFor(tx, tomorrow));
    expect(board.plan).toMatchObject({ trigger: 'scheduled', assignedCount: 1 });
    expect(board.routes[0]?.stops.map((s) => [s.jobId, s.status])).toEqual([[ready, 'assigned'], [waiting, 'tires_ordered']]);
    const builtFor = async () => (await owner.query('select count(*)::int n from dispatch.plans where org_id = $1', [org])).rows[0]?.n;
    const before = await builtFor();
    await sweepPlanning(db);
    expect(await builtFor()).toBe(before);
  });

  it('assigns the routed job to its technician when its tires arrive', async () => {
    const board = await as((tx) => boardFor(tx, tomorrow));
    const waiting = board.routes[0]?.stops.find((s) => s.status === 'tires_ordered')?.jobId ?? '';
    const job = await as((tx, p) => getJob(tx, p, waiting));
    await as((tx, p) => transitionJob(tx, p, waiting, { to: 'tires_received', version: job?.version ?? 0 }));
    await relayOnce(db, consumers, { batchSize: 200, leaseSeconds: 60, maxAttempts: 3, now: () => Date.now(), random: () => 0 });
    expect((await as((tx, p) => getJob(tx, p, waiting)))?.assignedUserId).toBe(tech);
  });

  it('lets the workers’ system role see only that an organization has shifts coming', async () => {
    await expect(db.sweep((tx) => tx.query('select user_id from dispatch.shifts'))).rejects.toThrow(/permission denied/);
  });
});
