/**
 * The customer's tracking link and the job's message list through the API (ADR 0028): the link opens
 * with no sign-in, shows the van only while the technician is on the way (from the phone's GPS points),
 * and says nothing personal; texts consent round-trips on the customer.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Customer, Job, Location, ProblemDetails, Quote, RuleSetVersion, Tracking, Vehicle } from '@lugsy/contracts';
import { createPgTenancy } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { trackingLinkFor } from '@lugsy/jobs';
import { sendJobMessage } from '@lugsy/messages';
import { fixture, headers, ids, makeTestApp } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());

const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const { app, clock } = makeTestApp({ tenancy, limits: { ipPerMinute: 10_000, userPerMinute: 10_000, bookingsPerMinute: 10_000 } });
const org = randomUUID();
type Who = 'owner' | 'tech';
const send = (method: string, path: string, who: Who, body?: unknown, key?: string) =>
  app.request(path, { method, headers: headers(who, org, key ? { 'idempotency-key': key } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async <T,>(res: Response, schema: { parse: (v: unknown) => T }, status = 200): Promise<T> => {
  const body: unknown = await res.json();
  if (res.status !== status) throw new Error(`${res.status}: ${JSON.stringify(body)}`);
  return schema.parse(body);
};
const minutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const system = <T,>(fn: Parameters<typeof tenancy.forSystem<T>>[1]) => tenancy.forSystem({ orgId: org, correlationId: randomUUID() }, fn);

let jobId = '';
let customerId = '';
let token = '';

beforeAll(async () => {
  clock.now = Date.now();
  for (const u of fixture.users) await owner.query('insert into core.users (id, email, display_name) values ($1, $2, $3) on conflict do nothing', [u.id, u.email ?? null, u.displayName]);
  await seedFixture(owner, {
    users: [],
    organizations: [{ id: org, name: 'Tango Tracking Tires', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: ids.owner, roleKeys: ['owner'] }, { orgId: org, userId: ids.tech, roleKeys: ['technician'] }],
  });
  const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };
  const draft = await json(await send('POST', '/v1/service-studio/rule-sets', 'owner', { rules }, 'tt-rules-1'), RuleSetVersion, 201);
  await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, 'owner', { version: draft.version }, 'tt-rules-2');

  const c = await json(await send('POST', '/v1/customers', 'owner', { name: 'Tracy Track', email: 'tracy@example.com', phone: '+16175550199', textsOk: true }, 'tt-cust-1'), Customer, 201);
  customerId = c.id;
  expect(c.textsOk).toBe(true);
  const v = await json(await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', { make: 'Mazda', model: 'CX-5' }, 'tt-veh-1'), Vehicle, 201);
  const l = await json(await send('POST', `/v1/customers/${c.id}/locations`, 'owner', { address: { line1: '9 Harbor St', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.355, lng: -71.05 }, 'tt-loc-1'), Location, 201);
  const q = await json(await send('POST', '/v1/quotes', 'owner', { customerId: c.id, vehicleId: v.id, tire: { description: 'Test tire', unitPriceCents: 15000 }, tireCount: 4 }, 'tt-quote-1'), Quote, 201);
  await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', { version: 1 }, 'tt-quote-2');
  const van = (await (await send('POST', '/v1/vans', 'owner', { name: 'Tracking Van', capabilities: { maxRimIn: 22 }, home: { lat: 42.3, lng: -71.1 } }, 'tt-van-1')).json()) as { id: string };
  const shift = (await (await send('POST', '/v1/shifts', 'owner', { userId: ids.tech, vanId: van.id, start: minutes(-90), end: minutes(6 * 60) }, 'tt-shift-1')).json()) as { id: string; version: number };
  const job = await json(await send('POST', '/v1/jobs', 'owner', { quoteId: q.id, locationId: l.id, window: { start: minutes(-60), end: minutes(120) } }, 'tt-job-1'), Job, 201);
  jobId = (await json(await send('POST', `/v1/jobs/${job.id}/assign`, 'owner', { version: job.version, userId: ids.tech }, 'tt-job-2'), Job)).id;
  expect((await send('POST', `/v1/shifts/${shift.id}/clock-in`, 'tech', { version: shift.version }, 'tt-clock-1')).status).toBe(200);
  token = (await system((tx) => trackingLinkFor(tx, jobId)))!;
});

afterAll(() => {
  clock.now = 1_800_000_000_000;
});

const open = (t: string) => app.request(`/v1/public/track/${t}`);

describe('the tracking link', () => {
  it('opens with no sign-in and shows the van only while the technician is on the way', async () => {
    const before = await json(await open(token), Tracking);
    expect(before).toMatchObject({ company: { name: 'Tango Tracking Tires' }, phase: 'scheduled', van: null });

    const progress = await send('POST', `/v1/jobs/${jobId}/progress`, 'tech', { to: 'en_route', at: minutes(-1) }, 'tt-prog-1');
    expect(progress.status).toBe(200);
    const pings = await send('POST', '/v1/tech/pings', 'tech', { points: [{ at: minutes(0), lat: 42.36, lng: -71.0, accuracyM: 8 }] }, 'tt-ping-1');
    expect(await pings.json()).toMatchObject({ accepted: 1 });

    const onTheWay = await json(await open(token), Tracking);
    expect(onTheWay).toMatchObject({ phase: 'on_the_way', van: { lat: 42.36, lng: -71.0 } });
    expect(onTheWay.etaMinutes).toBeGreaterThan(0);
    expect(onTheWay.technician?.firstName).toBeTruthy();
    expect(JSON.stringify(onTheWay)).not.toMatch(/Tracy|tracy@|6175550199|Harbor|02110|Mazda/);
  });

  it('answers 404 for a link that does not exist and refuses one that is not a token', async () => {
    const missing = await open('B'.repeat(32));
    expect(missing.status).toBe(404);
    expect(ProblemDetails.parse(await missing.json()).code).toBe('tracking.not_found');
    expect((await open('not-a-token')).status).toBe(422);
  });
});

describe('technicians', () => {
  it('lists field workers by name for people who view dispatch, not for technicians', async () => {
    const res = await send('GET', '/v1/technicians', 'owner');
    expect(res.status).toBe(200);
    // Owners hold field work too (a one-person shop): everyone who can do jobs is listed.
    expect(((await res.json()) as { items: Array<{ userId: string }> }).items.map((t) => t.userId).sort()).toEqual([ids.owner, ids.tech].sort());
    expect((await send('GET', '/v1/technicians', 'tech')).status).toBe(403);
  });
});

describe('the job’s messages', () => {
  it('lists what the customer was sent for the office, not for technicians', async () => {
    const recorded = { email: { send: async () => ({ ok: true as const, provider: 'test', ref: null }) }, sms: null };
    await system((tx) => sendJobMessage(tx, recorded, { track: (t) => `https://t.example.com/#${t}`, staffApp: 'https://x.example.com' }, { eventId: randomUUID(), kind: 'on_the_way', jobId, now: new Date() }));
    const res = await send('GET', `/v1/jobs/${jobId}/messages`, 'owner');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([
      expect.objectContaining({ kind: 'on_the_way', channel: 'email', status: 'sent' }),
      expect.objectContaining({ kind: 'on_the_way', channel: 'sms', status: 'skipped', skipReason: 'not_configured' }),
    ]);
    expect((await send('GET', `/v1/jobs/${jobId}/messages`, 'tech')).status).toBe(403);
  });

  it('withdraws texts consent when the phone number is removed', async () => {
    const current = await json(await send('GET', `/v1/customers/${customerId}`, 'owner'), Customer.passthrough());
    const updated = await json(await send('PATCH', `/v1/customers/${customerId}`, 'owner', { version: current.version, phone: null }, 'tt-cust-2'), Customer);
    expect(updated).toMatchObject({ phone: null, textsOk: false });
  });
});
