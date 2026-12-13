/**
 * The step's acceptance test: a job completes with the phone offline and syncs once, correctly.
 *
 * The phone queues everything while offline, each action with its own Idempotency-Key and the time it
 * happened by the phone's clock. When it reconnects it syncs the queue in order; some responses are
 * lost and resent; then the whole queue is replayed again (the app crashed before clearing it); then a
 * late copy of "installed" and a stale step arrive under fresh keys. The job ends installed, with every
 * status change, step, photo and GPS point recorded exactly once, at the phone's times.
 *
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Customer, Job, JobChecklist, Location, MediaList, MediaUpload, PingResult, ProblemDetails, ProgressResult, Quote, RuleSetVersion, StepResult, TechDay, Vehicle } from '@lugsy/contracts';
import { createPgTenancy } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { localDay } from '@lugsy/dispatch';
import { fixture, headers, ids, makeTestApp, midMorningZone } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());

const { app, clock, storage } = makeTestApp({ tenancy: createPgTenancy(owner, { allowPrivilegedLogin: true }), limits: { ipPerMinute: 10_000, userPerMinute: 10_000, bookingsPerMinute: 10_000 } });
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
const count = async (sql: string, values: unknown[]) => (await owner.query<{ n: number }>(sql, values)).rows[0]?.n;

let jobId = '';
let shiftId = '';
let vanId = '';
let day = '';
// A time zone where it is mid-morning now, so the job (from an hour ago to two hours ahead) is on today
// whatever hour the suite runs.
const zone = midMorningZone();

beforeAll(async () => {
  clock.now = Date.now(); // this suite's phone and server share the real clock
  // The shared test users may already exist when the other API suite ran first on this database.
  for (const u of fixture.users) await owner.query('insert into core.users (id, email, display_name) values ($1, $2, $3) on conflict do nothing', [u.id, u.email ?? null, u.displayName]);
  await seedFixture(owner, {
    users: [],
    organizations: [{ id: org, name: 'Foxtrot Field Tires', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: ids.owner, roleKeys: ['owner'] }, { orgId: org, userId: ids.tech, roleKeys: ['technician'] }],
  });
  await owner.query('update core.organizations set time_zone = $2 where id = $1', [org, zone]);
  // Saved without a checklist: the standard one applies.
  const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };
  const draft = await json(await send('POST', '/v1/service-studio/rule-sets', 'owner', { rules }, 'fx-rules-1'), RuleSetVersion, 201);
  expect(draft.rules.checklist?.steps.map((s) => s.key)).toContain('customer_signature');
  await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, 'owner', { version: draft.version }, 'fx-rules-2');

  const c = await json(await send('POST', '/v1/customers', 'owner', { name: 'Offline Olivia' }, 'fx-cust-1'), Customer, 201);
  const v = await json(await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', { make: 'Subaru', model: 'Forester', frontTireSize: '225/60R17' }, 'fx-veh-1'), Vehicle, 201);
  const l = await json(await send('POST', `/v1/customers/${c.id}/locations`, 'owner', { address: { line1: '12 Garage Ln', city: 'Quincy', region: 'MA', postalCode: '02169', country: 'US' }, lat: 42.25, lng: -71.0 }, 'fx-loc-1'), Location, 201);
  const q = await json(await send('POST', '/v1/quotes', 'owner', { customerId: c.id, vehicleId: v.id, tire: { description: 'Michelin CrossClimate2 225/60R17', unitPriceCents: 19900 }, tireCount: 4 }, 'fx-quote-1'), Quote, 201);
  await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', { version: 1 }, 'fx-quote-2');
  const van = (await (await send('POST', '/v1/vans', 'owner', { name: 'Field Van', capabilities: { maxRimIn: 22 }, home: { lat: 42.25, lng: -71.0 } }, 'fx-van-1')).json()) as { id: string };
  vanId = van.id;
  const shift = (await (await send('POST', '/v1/shifts', 'owner', { userId: ids.tech, vanId, start: minutes(-90), end: minutes(6 * 60) }, 'fx-shift-1')).json()) as { id: string; version: number };
  shiftId = shift.id;
  const job = await json(await send('POST', '/v1/jobs', 'owner', { quoteId: q.id, locationId: l.id, window: { start: minutes(-60), end: minutes(120) } }, 'fx-job-1'), Job, 201);
  jobId = (await json(await send('POST', `/v1/jobs/${job.id}/assign`, 'owner', { version: job.version, userId: ids.tech }, 'fx-job-2'), Job)).id;
  day = localDay(Date.now(), zone);

  // Start of day, online: the technician clocks in. (An hour ago, as the phone saw it.)
  const clocked = await send('POST', `/v1/shifts/${shiftId}/clock-in`, 'tech', { version: shift.version }, 'fx-clock-1');
  expect(clocked.status).toBe(200);
  await owner.query("update dispatch.shifts set clock_in_at = now() - interval '80 minutes' where id = $1", [shiftId]);
});

afterAll(() => {
  clock.now = 1_800_000_000_000;
});

/** One queued action. Photo actions are resolved at sync time: the server names the file. */
type Queued =
  | { kind: 'request'; key: string; method: string; path: () => string; body: () => unknown }
  | { kind: 'photo'; key: string; mediaKind: 'before' | 'after' | 'signature'; takenAt: string; step: string; stepAt: string };

/** What the phone recorded while offline: about 50 minutes of work, by its own clock. Built once: a resend is byte for byte the same. */
const queueBase = Date.now() - 50 * 60_000;
function offlineQueue(): Queued[] {
  const t = (m: number) => new Date(queueBase + m * 60_000).toISOString();
  const req = (key: string, method: string, path: () => string, body: () => unknown): Queued => ({ kind: 'request', key, method, path, body });
  return [
    req('q-ping-1', 'POST', () => '/v1/tech/pings', () => ({ points: [0, 5, 10, 15].map((m) => ({ at: t(m), lat: 42.27 - m * 0.001, lng: -71.02, speedMps: 11, accuracyM: 6 })) })),
    req('q-progress-1', 'POST', () => `/v1/jobs/${jobId}/progress`, () => ({ to: 'en_route', at: t(1) })),
    req('q-progress-2', 'POST', () => `/v1/jobs/${jobId}/progress`, () => ({ to: 'on_site', at: t(20) })),
    { kind: 'photo', key: 'q-photo-before', mediaKind: 'before', takenAt: t(21), step: 'photo_before', stepAt: t(21) },
    req('q-step-inspect', 'PUT', () => `/v1/jobs/${jobId}/checklist/inspect_wheels`, () => ({ at: t(22), done: true })),
    req('q-step-torque-1', 'PUT', () => `/v1/jobs/${jobId}/checklist/torque_lugs`, () => ({ at: t(25), value: 100 })),
    req('q-step-torque-2', 'PUT', () => `/v1/jobs/${jobId}/checklist/torque_lugs`, () => ({ at: t(27), value: 110 })),
    req('q-step-pressure', 'PUT', () => `/v1/jobs/${jobId}/checklist/pressure_set`, () => ({ at: t(28), value: 35 })),
    { kind: 'photo', key: 'q-photo-after', mediaKind: 'after', takenAt: t(30), step: 'photo_after', stepAt: t(30) },
    { kind: 'photo', key: 'q-photo-signature', mediaKind: 'signature', takenAt: t(31), step: 'customer_signature', stepAt: t(31) },
    req('q-progress-3', 'POST', () => `/v1/jobs/${jobId}/progress`, () => ({ to: 'installed', at: t(32) })),
    req('q-ping-2', 'POST', () => '/v1/tech/pings', () => ({ points: [33, 38].map((m) => ({ at: t(m), lat: 42.25, lng: -71.0, accuracyM: 5 })) })),
  ];
}

const PHOTO_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

/**
 * Syncs the queue in order the way the app does. Keys in `lose` lose their first response (sent, but
 * the connection dropped): the phone resends with the same key and must get the same answer back.
 */
async function sync(queue: Queued[], lose: ReadonlySet<string> = new Set()): Promise<Array<{ key: string; status: number; replayed: boolean; body: unknown }>> {
  const out: Array<{ key: string; status: number; replayed: boolean; body: unknown }> = [];
  const call = async (key: string, method: string, path: string, body: unknown) => {
    if (lose.has(key)) await send(method, path, 'tech', body, key); // the answer never arrives
    const res = await send(method, path, 'tech', body, key);
    const parsed: unknown = await res.json();
    out.push({ key, status: res.status, replayed: res.headers.get('idempotent-replayed') === 'true', body: parsed });
    return { status: res.status, body: parsed };
  };
  for (const a of queue) {
    if (a.kind === 'request') {
      await call(a.key, a.method, a.path(), a.body());
      continue;
    }
    const created = await call(`${a.key}-create`, 'POST', `/v1/jobs/${jobId}/media`, { kind: a.mediaKind, contentType: 'image/jpeg', bytes: PHOTO_BYTES.byteLength, takenAt: a.takenAt });
    const upload = MediaUpload.parse(created.body);
    storage.acceptUpload(upload.upload.url, PHOTO_BYTES, 'image/jpeg'); // the phone (re)sends the file to its link
    await call(`${a.key}-complete`, 'POST', `/v1/jobs/${jobId}/media/${upload.media.id}/complete`, undefined);
    await call(`${a.key}-step`, 'PUT', `/v1/jobs/${jobId}/checklist/${a.step}`, { at: a.stepAt, mediaId: upload.media.id });
  }
  return out;
}

describe('a job completed offline syncs once, correctly', () => {
  let first: Awaited<ReturnType<typeof sync>> = [];

  it('shows the job on the technician’s day before going offline', async () => {
    await send('POST', '/v1/dispatch/plans', 'owner', { date: day }, 'fx-plan-1');
    const view = await json(await send('GET', `/v1/tech/day?date=${day}`, 'tech'), TechDay);
    const listed = [...view.stops.map((s) => s.jobId), ...view.otherJobs.map((j) => j.jobId)];
    expect(listed).toContain(jobId);
    expect(view.van?.id).toBe(vanId);
    expect(view.shift?.clockInAt).not.toBeNull();
  });

  it('syncs the queue in order, answering resent requests with the same response', async () => {
    const queue = offlineQueue();
    first = await sync(queue, new Set(['q-progress-2', 'q-photo-after-complete', 'q-step-torque-2', 'q-progress-3']));
    expect(first.filter((r) => r.status >= 300)).toEqual([]);
    // The resent ones were answered from the idempotency store, not done twice.
    expect(first.filter((r) => r.replayed).map((r) => r.key).sort()).toEqual(['q-photo-after-complete', 'q-progress-2', 'q-progress-3', 'q-step-torque-2']);
    expect(ProgressResult.parse(first.find((r) => r.key === 'q-progress-3')?.body)).toMatchObject({ applied: true, job: { status: 'installed' } });
    expect(PingResult.parse(first.find((r) => r.key === 'q-ping-1')?.body)).toEqual({ accepted: 4, duplicates: 0, ignored: 0 });
  });

  it('changes nothing when the whole queue is synced again', async () => {
    const before = await count('select count(*)::int n from core.event_log where aggregate_id = $1', [jobId]);
    const again = await sync(offlineQueue());
    expect(again.every((r) => r.replayed && r.status < 300)).toBe(true);
    // Same answers as the first time, action by action.
    const firstByKey = new Map(first.map((r) => [r.key, r.body]));
    for (const r of again) expect(r.body).toEqual(firstByKey.get(r.key));
    expect(await count('select count(*)::int n from core.event_log where aggregate_id = $1', [jobId])).toBe(before);
  });

  it('answers late copies sent under new keys without changing anything', async () => {
    const lateInstall = await json(await send('POST', `/v1/jobs/${jobId}/progress`, 'tech', { to: 'installed', at: minutes(-18) }, 'late-install-1'), ProgressResult);
    expect(lateInstall).toMatchObject({ applied: false, job: { status: 'installed' } });
    const staleStep = await json(await send('PUT', `/v1/jobs/${jobId}/checklist/torque_lugs`, 'tech', { at: minutes(-25), value: 100 }, 'late-step-1'), StepResult);
    expect(staleStep).toMatchObject({ applied: false, step: { value: 110 } });
    const newer = await send('PUT', `/v1/jobs/${jobId}/checklist/torque_lugs`, 'tech', { at: minutes(-1), value: 120 }, 'late-step-2');
    expect(newer.status).toBe(409);
    expect(ProblemDetails.parse(await newer.json()).code).toBe('job.not_on_site');
  });

  it('ends with each change recorded exactly once, at the phone’s times', async () => {
    const job = await json(await send('GET', `/v1/jobs/${jobId}`, 'owner'), Job);
    expect(job.status).toBe('installed');

    const ev = (await owner.query<{ event_type: string; payload: { to?: string; stepKey?: string; version?: number } }>('select event_type, payload from core.event_log where aggregate_id = $1 order by id', [jobId])).rows;
    expect(ev.filter((e) => e.event_type === 'job.status_changed').map((e) => e.payload.to)).toEqual(['booked', 'assigned', 'en_route', 'on_site', 'installed']);
    expect(ev.filter((e) => e.event_type === 'job.step_recorded').map((e) => `${e.payload.stepKey}@${e.payload.version}`)).toEqual([
      'photo_before@1', 'inspect_wheels@1', 'torque_lugs@1', 'torque_lugs@2', 'pressure_set@1', 'photo_after@1', 'customer_signature@1',
    ]);
    expect(ev.filter((e) => e.event_type === 'job.media_added')).toHaveLength(3);

    const queue = offlineQueue();
    const phoneAt = (key: string) => {
      const a = queue.find((q) => q.key === key);
      return a?.kind === 'request' ? (a.body() as { at: string }).at : '';
    };
    const milestones = (await owner.query<{ status: string; field_at: Date }>('select status, field_at from jobs.milestones where job_id = $1 order by field_at', [jobId])).rows;
    expect(milestones.map((m) => [m.status, m.field_at.toISOString()])).toEqual([
      ['en_route', phoneAt('q-progress-1')],
      ['on_site', phoneAt('q-progress-2')],
      ['installed', phoneAt('q-progress-3')],
    ]);

    const checklist = await json(await send('GET', `/v1/jobs/${jobId}/checklist`, 'tech'), JobChecklist);
    expect(checklist.complete).toBe(true);
    expect(checklist.items.find((i) => i.key === 'torque_lugs')).toMatchObject({ value: 110, version: 2, at: phoneAt('q-step-torque-2') });

    const media = await json(await send('GET', `/v1/jobs/${jobId}/media`, 'tech'), MediaList);
    expect(media.items.map((m) => [m.kind, m.status])).toEqual([['before', 'stored'], ['after', 'stored'], ['signature', 'stored']]);
    expect(media.items.every((m) => m.downloadUrl !== null)).toBe(true);
    expect(await count('select count(*)::int n from jobs.job_media where job_id = $1', [jobId])).toBe(3);

    expect(await count('select count(*)::int n from dispatch.van_pings where van_id = $1', [vanId])).toBe(6);
    const pos = (await owner.query<{ at: Date }>('select at from dispatch.van_positions where van_id = $1', [vanId])).rows[0];
    expect(pos?.at.toISOString()).toBe(new Date(queueBase + 38 * 60_000).toISOString()); // the newest point
  });
});
