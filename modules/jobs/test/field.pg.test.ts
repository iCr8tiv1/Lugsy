/**
 * Field work against real Postgres: the checklist frozen in the rule set, progress through the field
 * statuses with catch-up and repeats, steps where the latest phone time wins, photos and signatures
 * through private storage, the installed gate (and a manager's waiver), erasure, and tenancy.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STANDARD_CHECKLIST } from '@lugsy/contracts';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createQuote, decideQuote } from '@lugsy/quote';
import {
  assignJob,
  completeMedia,
  createJob,
  createMedia,
  eraseMediaForCustomer,
  getChecklist,
  getJob,
  listMedia,
  recordProgress,
  recordStep,
  transitionJob,
} from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
/**
 * A small in-memory MediaStore (modules cannot import adapters, even in tests). acceptUpload is what a
 * phone sending the file to its upload link does.
 */
function memoryStore() {
  const files = new Map<string, number>();
  const links = new Map<string, { key: string; bytes: number }>();
  return {
    async uploadUrl(o: { key: string; contentType: string; bytes: number; expiresInSeconds: number }) {
      const token = randomUUID();
      links.set(token, { key: o.key, bytes: o.bytes });
      return { url: `memory://${o.key}?token=${token}`, method: 'PUT' as const, headers: { 'content-type': o.contentType }, expiresAt: new Date(Date.now() + o.expiresInSeconds * 1000) };
    },
    async downloadUrl(key: string, expiresInSeconds: number) {
      return { url: `memory://${key}?download=1`, expiresAt: new Date(Date.now() + expiresInSeconds * 1000) };
    },
    async head(key: string) {
      const bytes = files.get(key);
      return bytes === undefined ? null : { bytes, contentType: 'image/jpeg' };
    },
    async remove(keys: readonly string[]) {
      for (const k of keys) files.delete(k);
    },
    acceptUpload(url: string, body: Uint8Array) {
      const link = links.get(new URL(url).searchParams.get('token') ?? '');
      if (!link || link.bytes !== body.byteLength) throw new Error('upload refused');
      files.set(link.key, body.byteLength);
    },
    keys: () => [...files.keys()],
  };
}
const store = memoryStore();

const u = { boss: randomUUID(), tech: randomUUID(), tech2: randomUUID(), outsider: randomUUID() };
const org = randomUUID();
const other = randomUUID();
type Who = keyof typeof u;

async function as<T>(who: Who, fn: (tx: Tx, p: Principal) => Promise<T>, orgId = org): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(`${who} has no access: ${s.access.reason}`);
    return fn(s.tx, s.access.principal);
  });
}
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const now = () => Date.now();

beforeAll(async () => {
  await seedFixture(owner, {
    users: Object.entries(u).map(([name, id]) => ({ id, displayName: name })),
    organizations: [
      { id: org, name: 'Field Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Other Co', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.tech, roleKeys: ['technician'] },
      { orgId: org, userId: u.tech2, roleKeys: ['technician'] },
      { orgId: other, userId: u.outsider, roleKeys: ['owner'] },
    ],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: STANDARD_CHECKLIST });
    await publishRuleSet(tx, d.id, 1);
  });
});

/** A job booked from an accepted quote and assigned to the technician. */
async function assignedJob(tech: Who = 'tech') {
  return as('boss', async (tx, p) => {
    const c = await createCustomer(tx, { name: `Field Customer ${randomUUID().slice(0, 6)}`, marketingOk: false, allowDuplicate: true });
    if (!c.ok) throw new Error('customer');
    const vehicle = await addVehicle(tx, c.customer.id, { make: 'Toyota', model: 'Tacoma', frontTireSize: '265/70R16' });
    const location = await addLocation(tx, c.customer.id, { label: 'Work', address: { line1: '1 Main St', city: 'Quincy', region: 'MA', postalCode: '02169', country: 'US' }, lat: 42.25, lng: -71.0 });
    const q = await createQuote(tx, { customerId: c.customer.id, vehicleId: vehicle?.id, tire: { description: 'Test tire 265/70R16', unitPriceCents: 15000 }, tireCount: 4 });
    if (!q.ok) throw new Error(q.reason);
    if (!(await decideQuote(tx, q.quote.id, 1, 'accepted')).ok) throw new Error('accept');
    const j = await createJob(tx, p, { quoteId: q.quote.id, locationId: location?.id ?? '', window: { start: hours(-1), end: hours(2) } });
    if (!j.ok) throw new Error(j.reason);
    const a = await assignJob(tx, p, j.job.id, { version: j.job.version, userId: u[tech] });
    if (!a.ok) throw new Error(a.reason);
    return { jobId: j.job.id, customerId: c.customer.id };
  });
}

/** Uploads a photo or signature the way the phone does, and confirms it. */
async function upload(jobId: string, kind: 'before' | 'after' | 'tire_label' | 'signature' | 'damage', who: Who = 'tech') {
  const created = await as(who, (tx, p) => createMedia(tx, p, store, jobId, { kind, contentType: 'image/jpeg', bytes: 4, takenAt: ago(1) }, now()));
  if (!created.ok) throw new Error(created.reason);
  store.acceptUpload(created.upload.url, new Uint8Array([1, 2, 3, 4]));
  const done = await as(who, (tx, p) => completeMedia(tx, p, store, jobId, created.media.id));
  if (!done.ok) throw new Error(done.reason);
  return done.media.id;
}

/** Records every required step of the standard checklist. */
async function completeChecklist(jobId: string) {
  const at = ago(2);
  const steps: Array<[string, Parameters<typeof recordStep>[4]]> = [
    ['photo_before', { at, mediaId: await upload(jobId, 'before') }],
    ['inspect_wheels', { at, done: true }],
    ['torque_lugs', { at, value: 110 }],
    ['pressure_set', { at, value: 35 }],
    ['photo_after', { at, mediaId: await upload(jobId, 'after') }],
    ['customer_signature', { at, mediaId: await upload(jobId, 'signature') }],
  ];
  for (const [key, body] of steps) {
    const r = await as('tech', (tx, p) => recordStep(tx, p, jobId, key, body, now()));
    if (!r.ok) throw new Error(`${key}: ${r.reason}`);
  }
}

const events = async (jobId: string) =>
  (await owner.query<{ event_type: string; payload: Record<string, unknown> }>('select event_type, payload from core.event_log where aggregate_id = $1 order by id', [jobId])).rows;

describe('the checklist', () => {
  it('comes from the rule set the job was booked under, with nothing recorded yet', async () => {
    const { jobId } = await assignedJob();
    const c = await as('tech', (tx) => getChecklist(tx, jobId));
    expect(c?.items.map((i) => i.key)).toEqual(STANDARD_CHECKLIST.steps.map((s) => s.key));
    expect(c?.complete).toBe(false);
    expect(c?.missing).toEqual(['photo_before', 'inspect_wheels', 'torque_lugs', 'pressure_set', 'photo_after', 'customer_signature']);
    expect(c?.items.find((i) => i.key === 'torque_lugs')).toMatchObject({ kind: 'measure', unit: 'ft_lb', min: 50, max: 200, done: false, value: null, version: 0 });
  });
});

describe('progress through the field statuses', () => {
  it('lets only the technician (or a manager) move it, with a believable phone time', async () => {
    const { jobId } = await assignedJob();
    expect(await as('tech2', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: ago(1) }, now()))).toEqual({ ok: false, reason: 'not_assignee' });
    expect(await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: hours(1) }, now()))).toEqual({ ok: false, reason: 'bad_time' });
    expect(await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: hours(-24 * 8) }, now()))).toEqual({ ok: false, reason: 'bad_time' });
    const r = await as('boss', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: ago(1) }, now()));
    expect(r).toMatchObject({ ok: true, applied: true, job: { status: 'en_route' } });
  });

  it('catches up skipped steps, records phone times, and answers repeats without changing anything', async () => {
    const { jobId } = await assignedJob();
    const onSiteAt = ago(30);
    const first = await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: onSiteAt }, now()));
    expect(first).toMatchObject({ ok: true, applied: true, job: { status: 'on_site' } });
    const again = await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(5) }, now()));
    expect(again).toMatchObject({ ok: true, applied: false, job: { status: 'on_site' } });
    const late = await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: ago(40) }, now()));
    expect(late).toMatchObject({ ok: true, applied: false, job: { status: 'on_site' } });

    const changes = (await events(jobId)).filter((e) => e.event_type === 'job.status_changed').map((e) => [e.payload.from, e.payload.to, e.payload.reason]);
    expect(changes.slice(-2)).toEqual([['assigned', 'en_route', { code: 'field_catch_up' }], ['en_route', 'on_site', {}]]);
    const milestones = (await owner.query<{ status: string; field_at: Date }>('select status, field_at from jobs.milestones where job_id = $1 order by field_at, status', [jobId])).rows;
    // The first on-site time is kept; the repeat did not overwrite it.
    expect(milestones.map((m) => [m.status, m.field_at.toISOString()])).toEqual([['en_route', onSiteAt], ['on_site', onSiteAt]]);
  });

  it('refuses installed until every required step is recorded, then installs', async () => {
    const { jobId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(10) }, now()));
    const early = await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'installed', at: ago(1) }, now()));
    expect(early).toMatchObject({ ok: false, reason: 'checklist_incomplete' });
    if (early.ok || early.reason !== 'checklist_incomplete') throw new Error('expected incomplete');
    expect(early.missing).toContain('customer_signature');

    await completeChecklist(jobId);
    const done = await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'installed', at: ago(1) }, now()));
    expect(done).toMatchObject({ ok: true, applied: true, job: { status: 'installed' } });
    expect((await as('tech', (tx) => getChecklist(tx, jobId)))?.complete).toBe(true);
  });

  it('changes nothing when a jump straight to installed is refused for the checklist', async () => {
    const { jobId } = await assignedJob();
    const r = await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'installed', at: ago(1) }, now()));
    expect(r).toMatchObject({ ok: false, reason: 'checklist_incomplete' });
    expect((await as('tech', (tx, p) => getJob(tx, p, jobId)))?.status).toBe('assigned');
    expect((await owner.query<{ n: number }>('select count(*)::int n from jobs.milestones where job_id = $1', [jobId])).rows[0]?.n).toBe(0);
  });

  it('refuses a job that is not in the field (held, cancelled, not yet assigned) with its status', async () => {
    const { jobId } = await assignedJob();
    const j = (await as('boss', (tx, p) => getJob(tx, p, jobId)))!;
    await as('boss', (tx, p) => transitionJob(tx, p, jobId, { to: 'on_hold', version: j.version, reason: 'weather' }));
    expect(await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: ago(1) }, now()))).toEqual({ ok: false, reason: 'not_in_field', status: 'on_hold' });
  });
});

describe('checklist steps', () => {
  it('are recorded only on site, against the template, within range', async () => {
    const { jobId } = await assignedJob();
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(1), value: 100 }, now()))).toEqual({ ok: false, reason: 'not_on_site', status: 'assigned' });
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(10) }, now()));
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'no_such_step', { at: ago(1), done: true }, now()))).toEqual({ ok: false, reason: 'unknown_step' });
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(1), done: true }, now()))).toEqual({ ok: false, reason: 'wrong_input' });
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(1), value: 20 }, now()))).toEqual({ ok: false, reason: 'out_of_range', min: 50, max: 200, unit: 'ft_lb' });
    expect(await as('tech2', (tx, p) => recordStep(tx, p, jobId, 'inspect_wheels', { at: ago(1), done: true }, now()))).toEqual({ ok: false, reason: 'not_assignee' });
  });

  it('keep the latest recording by the phone clock; an older one arriving late changes nothing', async () => {
    const { jobId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(20) }, now()));
    const first = await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(10), value: 90 }, now()));
    expect(first).toMatchObject({ ok: true, applied: true, step: { value: 90, version: 1 } });
    const redo = await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(5), value: 110 }, now()));
    expect(redo).toMatchObject({ ok: true, applied: true, step: { value: 110, version: 2 } });
    const stale = await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(8), value: 95 }, now()));
    expect(stale).toMatchObject({ ok: true, applied: false, step: { value: 110, version: 2 } });
    const recorded = (await events(jobId)).filter((e) => e.event_type === 'job.step_recorded');
    expect(recorded.map((e) => e.payload)).toEqual([
      { jobId, stepKey: 'torque_lugs', kind: 'measure', version: 1 },
      { jobId, stepKey: 'torque_lugs', kind: 'measure', version: 2 },
    ]);
  });

  it('need a stored photo of the right kind for photo and signature steps', async () => {
    const { jobId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(20) }, now()));
    const pending = await as('tech', (tx, p) => createMedia(tx, p, store, jobId, { kind: 'before', contentType: 'image/jpeg', bytes: 4, takenAt: ago(1) }, now()));
    if (!pending.ok) throw new Error('media');
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'photo_before', { at: ago(1), mediaId: pending.media.id }, now()))).toEqual({ ok: false, reason: 'media_not_ready' });
    const after = await upload(jobId, 'after');
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'photo_before', { at: ago(1), mediaId: after }, now()))).toEqual({ ok: false, reason: 'media_mismatch' });
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'photo_after', { at: ago(1), mediaId: after }, now()))).toMatchObject({ ok: true, applied: true, step: { mediaId: after, done: true } });
  });

  it('a late copy after the job moved on is answered, not refused; a newer one is refused', async () => {
    const { jobId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(30) }, now()));
    await completeChecklist(jobId);
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'installed', at: ago(1) }, now()));
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(3), value: 110 }, now()))).toMatchObject({ ok: true, applied: false });
    expect(await as('tech', (tx, p) => recordStep(tx, p, jobId, 'torque_lugs', { at: ago(0), value: 120 }, now()))).toEqual({ ok: false, reason: 'not_on_site', status: 'installed' });
  });
});

describe('photos and signatures', () => {
  it('upload through a signed link, confirm once stored, and show to the technician with view links', async () => {
    const { jobId } = await assignedJob();
    expect(await as('tech', (tx, p) => createMedia(tx, p, store, jobId, { kind: 'damage', contentType: 'image/jpeg', bytes: 4, takenAt: ago(1) }, now()))).toEqual({ ok: false, reason: 'not_in_field', status: 'assigned' });
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: ago(5) }, now()));
    const created = await as('tech', (tx, p) => createMedia(tx, p, store, jobId, { kind: 'damage', contentType: 'image/jpeg', bytes: 4, takenAt: ago(1) }, now()));
    if (!created.ok) throw new Error(created.reason);
    expect(created.media).toMatchObject({ status: 'pending', kind: 'damage', bytes: 4, downloadUrl: null });
    expect(created.upload.url).toMatch(new RegExp(`^memory://${org}/jobs/${jobId}/${created.media.id}\\.jpg\\?token=`));

    expect(await as('tech', (tx, p) => completeMedia(tx, p, store, jobId, created.media.id))).toEqual({ ok: false, reason: 'not_uploaded' });
    store.acceptUpload(created.upload.url, new Uint8Array([9, 9, 9, 9]));
    const stored = await as('tech', (tx, p) => completeMedia(tx, p, store, jobId, created.media.id));
    expect(stored).toMatchObject({ ok: true, media: { status: 'stored' } });
    expect(await as('tech', (tx, p) => completeMedia(tx, p, store, jobId, created.media.id))).toMatchObject({ ok: true, media: { status: 'stored' } });
    expect((await events(jobId)).filter((e) => e.event_type === 'job.media_added').map((e) => e.payload)).toEqual([{ jobId, mediaId: created.media.id, kind: 'damage' }]);

    const listed = await as('tech', (tx, p) => listMedia(tx, p, store, jobId));
    if (!listed.ok) throw new Error(listed.reason);
    expect(listed.items).toEqual([expect.objectContaining({ id: created.media.id, status: 'stored', downloadUrl: expect.stringMatching(/^memory:\/\//) })]);
    expect(await as('tech2', (tx, p) => listMedia(tx, p, store, jobId))).toEqual({ ok: false, reason: 'not_assignee' });
  });

  it('are erased with the customer: files deleted, rows marked, an event per job, safe to repeat', async () => {
    const { jobId, customerId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(5) }, now()));
    const a = await upload(jobId, 'before');
    const b = await upload(jobId, 'signature');
    const keys = store.keys().filter((k) => k.includes(jobId));
    expect(keys).toHaveLength(2);
    expect(await tenancy.forSystem({ orgId: org, correlationId: randomUUID() }, (tx) => eraseMediaForCustomer(tx, store, customerId))).toBe(2);
    expect(store.keys().filter((k) => k.includes(jobId))).toEqual([]);
    const rows = (await owner.query<{ id: string; status: string }>('select id, status from jobs.job_media where job_id = $1 order by id', [jobId])).rows;
    expect(rows.map((r) => r.status)).toEqual(['erased', 'erased']);
    expect(rows.map((r) => r.id).sort()).toEqual([a, b].sort());
    expect((await events(jobId)).filter((e) => e.event_type === 'job.media_erased').map((e) => e.payload)).toEqual([{ jobId, count: 2 }]);
    expect(await tenancy.forSystem({ orgId: org, correlationId: randomUUID() }, (tx) => eraseMediaForCustomer(tx, store, customerId))).toBe(0);
  });
});

describe('the transitions endpoint and the checklist', () => {
  it('refuses installed with steps missing; a manager may waive it with the reason recorded; a technician may not', async () => {
    const { jobId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(5) }, now()));
    let j = (await as('tech', (tx, p) => getJob(tx, p, jobId)))!;
    const refused = await as('tech', (tx, p) => transitionJob(tx, p, jobId, { to: 'installed', version: j.version }));
    expect(refused).toMatchObject({ ok: false, reason: 'checklist_incomplete' });
    expect(await as('tech', (tx, p) => transitionJob(tx, p, jobId, { to: 'installed', version: j.version, reason: 'checklist_waived' }))).toEqual({ ok: false, reason: 'permission_denied', permission: 'jobs.manage' });
    j = (await as('boss', (tx, p) => getJob(tx, p, jobId)))!;
    const waived = await as('boss', (tx, p) => transitionJob(tx, p, jobId, { to: 'installed', version: j.version, reason: 'checklist_waived' }));
    expect(waived).toMatchObject({ ok: true, job: { status: 'installed' } });
    expect((await events(jobId)).at(-1)).toMatchObject({ event_type: 'job.status_changed', payload: { to: 'installed', reason: { code: 'checklist_waived' } } });
  });
});

describe('tenancy', () => {
  it('keeps steps, media and milestones inside the organization', async () => {
    const { jobId } = await assignedJob();
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'on_site', at: ago(5) }, now()));
    await as('tech', (tx, p) => recordStep(tx, p, jobId, 'inspect_wheels', { at: ago(1), done: true }, now()));
    await upload(jobId, 'before');
    const seen = await as(
      'outsider',
      async (tx) =>
        (
          await tx.query<{ steps: number; media: number; milestones: number }>(
            `select (select count(*)::int from jobs.job_steps where job_id = $1) steps,
                    (select count(*)::int from jobs.job_media where job_id = $1) media,
                    (select count(*)::int from jobs.milestones where job_id = $1) milestones`,
            [jobId],
          )
        ).rows[0],
      other,
    );
    expect(seen).toEqual({ steps: 0, media: 0, milestones: 0 });
    await expect(
      as('outsider', (tx) => tx.query("insert into jobs.milestones (org_id, job_id, status, field_at) values ($1, $2, 'on_site', now())", [org, jobId]), other),
    ).rejects.toThrow(/row-level security|violates/);
  });
});
