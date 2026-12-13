/**
 * Intelligence v0 through the API (ADR 0029): the rules find a job running late from the van's live
 * position and the knock-on effect on the next job, and a tire running low; a person accepts or rejects
 * each; decisions stand, resolved findings expire, and other organizations see nothing.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Customer, Job, Location, ProblemDetails, Quote, RefreshedSuggestions, RuleSetVersion, Suggestion, SuggestionList, Vehicle } from '@lugsy/contracts';
import { createPgTenancy } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { fixture, headers, ids, makeTestApp } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());

const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const { app, clock } = makeTestApp({ tenancy, limits: { ipPerMinute: 10_000, userPerMinute: 10_000, bookingsPerMinute: 10_000 } });
const org = randomUUID();
const other = randomUUID();
type Who = 'owner' | 'tech';
const send = (method: string, path: string, who: Who, body?: unknown, key?: string, orgId = org) =>
  app.request(path, { method, headers: headers(who, orgId, key ? { 'idempotency-key': key } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async <T,>(res: Response, schema: { parse: (v: unknown) => T }, status = 200): Promise<T> => {
  const body: unknown = await res.json();
  if (res.status !== status) throw new Error(`${res.status}: ${JSON.stringify(body)}`);
  return schema.parse(body);
};
const codeOf = async (res: Response) => ProblemDetails.parse(await res.json()).code;
const minutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
// The company's time zone is picked so it is mid-morning there whenever the suite runs: the jobs below
// span from 90 minutes ago to 100 minutes ahead, and must all fall on the company's today.
const zone = (() => {
  const offset = ((10 - new Date().getUTCHours() + 36) % 24) - 12; // hours ahead of UTC, -12..11
  return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`; // Etc/GMT-5 is UTC+5
})();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
let keys = 0;
const key = () => `intel-key-${(keys += 1)}`;
const refresh = async () => json(await send('POST', '/v1/intel/suggestions/refresh', 'owner', undefined, key()), RefreshedSuggestions);
const open = async () => (await json(await send('GET', '/v1/intel/suggestions', 'owner'), SuggestionList)).items;

const jobs: string[] = [];
const productId = randomUUID();

async function makeJob(n: number, window: { start: string; end: string }, lat: number, lng: number): Promise<string> {
  const c = await json(await send('POST', '/v1/customers', 'owner', { name: `Ivy Intel ${n}`, phone: `+1617555020${n}` }, key()), Customer, 201);
  const v = await json(await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', { make: 'Honda', model: 'CR-V' }, key()), Vehicle, 201);
  const l = await json(await send('POST', `/v1/customers/${c.id}/locations`, 'owner', { address: { line1: `${n} Main St`, city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat, lng }, key()), Location, 201);
  const q = await json(await send('POST', '/v1/quotes', 'owner', { customerId: c.id, vehicleId: v.id, tire: { description: 'Test tire', unitPriceCents: 15000 }, tireCount: 4 }, key()), Quote, 201);
  await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', { version: 1 }, key());
  const job = await json(await send('POST', '/v1/jobs', 'owner', { quoteId: q.id, locationId: l.id, window }, key()), Job, 201);
  return (await json(await send('POST', `/v1/jobs/${job.id}/assign`, 'owner', { version: job.version, userId: ids.tech }, key()), Job)).id;
}

beforeAll(async () => {
  clock.now = Date.now();
  for (const u of fixture.users) await owner.query('insert into core.users (id, email, display_name) values ($1, $2, $3) on conflict do nothing', [u.id, u.email ?? null, u.displayName]);
  await seedFixture(owner, {
    users: [],
    organizations: [
      { id: org, name: 'India Intel Tires', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Other Org', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [
      { orgId: org, userId: ids.owner, roleKeys: ['owner'] },
      { orgId: org, userId: ids.tech, roleKeys: ['technician'] },
      { orgId: other, userId: ids.owner, roleKeys: ['owner'] },
    ],
  });
  await owner.query('update core.organizations set time_zone = $2 where id = $1', [org, zone]);
  const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };
  const draft = await json(await send('POST', '/v1/service-studio/rule-sets', 'owner', { rules }, key()), RuleSetVersion, 201);
  await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, 'owner', { version: draft.version }, key());

  const van = (await (await send('POST', '/v1/vans', 'owner', { name: 'Intel Van', capabilities: { maxRimIn: 22 }, home: { lat: 42.36, lng: -71.06 } }, key())).json()) as { id: string };
  const shift = (await (await send('POST', '/v1/shifts', 'owner', { userId: ids.tech, vanId: van.id, start: minutes(-120), end: minutes(8 * 60) }, key())).json()) as { id: string; version: number };
  // The first job's window closes in 20 minutes; the second follows straight after.
  jobs.push(await makeJob(1, { start: minutes(-90), end: minutes(20) }, 42.355, -71.05));
  jobs.push(await makeJob(2, { start: minutes(30), end: minutes(100) }, 42.36, -71.04));
  expect((await send('POST', '/v1/dispatch/plans', 'owner', { date: today(), assign: true }, key())).status).toBe(201);
  expect((await send('POST', `/v1/shifts/${shift.id}/clock-in`, 'tech', { version: shift.version }, key())).status).toBe(200);

  // Stock: a hub holding three of a tire the company fits about four of a week from stock.
  await owner.query("insert into catalog.tire_products (id, brand, model, size) values ($1, 'Michelin', 'Defender2', '225/65R17')", [productId]);
  const [hub, supplier, customerSide] = [randomUUID(), randomUUID(), randomUUID()];
  await owner.query(
    `insert into supply.stock_locations (id, org_id, kind, name) values ($1, $4, 'hub', 'Hub'), ($2, $4, 'supplier', 'Distributor'), ($3, $4, 'disposal', 'Fitted')`,
    [hub, supplier, customerSide, org],
  );
  const move = (qty: number, from: string, to: string, reason: string, daysAgo: number) =>
    owner.query(`insert into supply.stock_moves (org_id, tire_product_id, quantity, from_location_id, to_location_id, reason, moved_at) values ($1, $2, $3, $4, $5, $6, now() - $7::interval)`, [org, productId, qty, from, to, reason, `${daysAgo} days`]);
  await move(19, supplier, hub, 'receive', 30);
  for (const d of [25, 18, 11, 4]) await move(4, hub, customerSide, 'install', d); // 16 fitted in 28 days: 4 a week
  // 3 left: lasts about five days, under the week a reorder takes.
});

afterAll(() => {
  clock.now = 1_800_000_000_000;
});

describe('Intelligence v0', () => {
  it('is behind its flag and the intel.read permission', async () => {
    expect(await codeOf(await send('GET', '/v1/intel/suggestions', 'owner'))).toBe('flag.off');
    await owner.query("update core.feature_flags set allow_orgs = array_append(allow_orgs, $1::uuid) where key = 'intel_suggestions'", [org]);
    expect((await send('GET', '/v1/intel/suggestions', 'tech')).status).toBe(403); // technicians do not hold intel.read
    expect(await open()).toEqual([]);
  });

  it('finds the late job from the van’s position, the knock-on delay, and the tire running low', async () => {
    // On the way, but the van is about 25 km out: it cannot make a window that closes in 20 minutes.
    expect((await send('POST', `/v1/jobs/${jobs[0]}/progress`, 'tech', { to: 'en_route', at: minutes(-1) }, key())).status).toBe(200);
    expect((await send('POST', '/v1/tech/pings', 'tech', { points: [{ at: minutes(0), lat: 42.15, lng: -71.05, accuracyM: 8 }] }, key())).status).toBe(200);

    expect(await refresh()).toEqual({ created: 3, updated: 0, expired: 0 });
    const items = await open();
    expect(items.map((s) => s.kind)).toEqual(['late_risk', 'late_risk', 'reorder']);
    expect(new Set(items.slice(0, 2).map((s) => (s.detail.kind === 'late_risk' ? s.detail.jobId : '')))).toEqual(new Set(jobs));
    const first = items.find((s) => s.detail.kind === 'late_risk' && s.detail.jobId === jobs[0])!;
    expect(first.detail).toMatchObject({ basis: 'live', technicianUserId: ids.tech });
    expect(items.find((s) => s.detail.kind === 'late_risk' && s.detail.jobId === jobs[1])!.detail).toMatchObject({ basis: 'projected' });
    expect(items[2]!.detail).toMatchObject({ kind: 'reorder', description: 'Michelin Defender2 225/65R17', freeOnHand: 3, usedFromStock: 16, perWeek: 4, quantity: 10 });
    expect(items.every((s) => s.model === 'rules' && s.modelVersion === 'intel-rules-1')).toBe(true);
    // Latest first: the job that will be later leads.
    const late = items.filter((s) => s.detail.kind === 'late_risk').map((s) => (s.detail.kind === 'late_risk' ? s.detail.minutesLate : 0));
    expect(late).toEqual([...late].sort((a, b) => b - a));
    // No personal data in what is stored.
    const stored = (await owner.query<{ blob: string }>("select string_agg(input::text || output::text, ' ') as blob from intel.suggestions where org_id = $1", [org])).rows[0]?.blob ?? '';
    expect(stored).not.toMatch(/Ivy Intel|6175550|Main St|02110|Honda/);

    expect(await refresh()).toEqual({ created: 0, updated: 0, expired: 0 }); // nothing changed: nothing piles up
    expect(await owner.query("select count(*)::int as n from core.event_log where org_id = $1 and event_type = 'suggestion.created'", [org]).then((r) => r.rows[0]?.n)).toBe(3);
  });

  it('records each decision once, with who and why, and keeps the decision standing', async () => {
    const items = await open();
    const reorder = items.find((s) => s.kind === 'reorder')!;
    const lateFirst = items.find((s) => s.detail.kind === 'late_risk' && s.detail.jobId === jobs[0])!;

    expect(await codeOf(await send('POST', `/v1/intel/suggestions/${reorder.id}/decision`, 'owner', { decision: 'accept', version: reorder.version + 1 }, key()))).toBe('suggestion.version_conflict');
    const accepted = await json(await send('POST', `/v1/intel/suggestions/${reorder.id}/decision`, 'owner', { decision: 'accept', version: reorder.version }, key()), Suggestion);
    expect(accepted).toMatchObject({ status: 'accepted', decidedBy: ids.owner, reason: null });
    expect(await codeOf(await send('POST', `/v1/intel/suggestions/${reorder.id}/decision`, 'owner', { decision: 'reject', version: accepted.version }, key()))).toBe('suggestion.already_decided');

    const rejected = await json(await send('POST', `/v1/intel/suggestions/${lateFirst.id}/decision`, 'owner', { decision: 'reject', version: lateFirst.version, reason: 'Customer said later is fine' }, key()), Suggestion);
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'Customer said later is fine' });

    // The tire still runs low and the job is still late, but a person decided: neither comes back today.
    expect(await refresh()).toEqual({ created: 0, updated: 0, expired: 0 });
    expect((await open()).map((s) => s.id)).toEqual(items.filter((s) => s.id !== reorder.id && s.id !== lateFirst.id).map((s) => s.id));
    const decided = await json(await send('GET', '/v1/intel/suggestions?status=accepted', 'owner'), SuggestionList);
    expect(decided.items.map((s) => s.id)).toEqual([reorder.id]);
    expect(await owner.query("select count(*)::int as n from core.event_log where org_id = $1 and event_type in ('suggestion.accepted', 'suggestion.rejected')", [org]).then((r) => r.rows[0]?.n)).toBe(2);
  });

  it('expires a finding that resolved itself, and keeps other organizations out', async () => {
    const [remaining] = await open();
    expect(remaining?.detail).toMatchObject({ kind: 'late_risk', jobId: jobs[1] });
    // The office puts the second job on hold (the customer asked to wait): no longer at risk today.
    const job = await json(await send('GET', `/v1/jobs/${jobs[1]}`, 'owner'), Job);
    const held = await send('POST', `/v1/jobs/${jobs[1]}/transitions`, 'owner', { to: 'on_hold', version: job.version, reason: 'customer_request' }, key());
    expect([held.status, held.status === 200 ? null : await held.json()]).toEqual([200, null]);
    expect(await refresh()).toMatchObject({ expired: 1 });
    expect(await open()).toEqual([]);
    expect(await codeOf(await send('POST', `/v1/intel/suggestions/${remaining!.id}/decision`, 'owner', { decision: 'accept', version: remaining!.version + 1 }, key()))).toBe('suggestion.already_decided');

    await owner.query("update core.feature_flags set allow_orgs = array_append(allow_orgs, $1::uuid) where key = 'intel_suggestions'", [other]);
    expect((await json(await send('GET', '/v1/intel/suggestions?status=accepted', 'owner', undefined, undefined, other), SuggestionList)).items).toEqual([]);
    expect(await codeOf(await send('POST', `/v1/intel/suggestions/${remaining!.id}/decision`, 'owner', { decision: 'accept', version: 1 }, key(), other))).toBe('suggestion.not_found');
  });
});
