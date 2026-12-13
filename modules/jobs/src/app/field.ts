import type { z } from 'zod';
import type { ChecklistItem, CreateMediaRequest, FieldStatus, Job, JobStatus, Media, RecordStepRequest } from '@lugsy/contracts';
import { emit, type Principal, type Tx } from '@lugsy/core';
import type { MediaStore } from '../domain/media-store';
import { decideTransition } from '../domain/transitions';
import { checklistOf, missingSteps, toItem, type StepRow } from './checklist';
import { mustGet, rules, transition } from './jobs';

/*
 * Field work: what the technician's phone does on a job. A phone loses signal, so every write here:
 * - says when it happened by the phone's clock (`at`), checked to be recent and not in the future;
 * - converges instead of failing when it arrives twice or late: progress already made answers with
 *   the job as it is (applied: false), and a checklist step keeps its latest recording by phone time;
 * - is made only by the job's technician, or by someone who manages jobs on their behalf.
 * Exact repeats are also caught earlier by the API's Idempotency-Key store.
 */

/** The field path in order. A job further along than the requested step has already done it. */
const PATH: readonly JobStatus[] = ['assigned', 'en_route', 'on_site', 'installed', 'paid', 'closed'];
const rank = (s: JobStatus) => PATH.indexOf(s);

/** How far from the server's clock a phone's time may be: a little ahead (clock drift), up to a week behind (offline). */
const MAX_AHEAD_MS = 5 * 60_000;
const MAX_BEHIND_MS = 7 * 24 * 3_600_000;
const UPLOAD_LINK_SECONDS = 15 * 60;
const VIEW_LINK_SECONDS = 5 * 60;
/** A job holds at most this many photos and signatures, pending or stored. */
const MAX_MEDIA_PER_JOB = 60;

/** Statuses in which media can be added (photos of damage on arrival, the work, the signature). */
const MEDIA_STATUSES: readonly JobStatus[] = ['en_route', 'on_site', 'installed'];
/** While a job is in these statuses its technician can see its photos (as with the site details). */
const MEDIA_VISIBLE_TO_ASSIGNEE: readonly JobStatus[] = ['assigned', 'en_route', 'on_site', 'installed'];

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' };

type FieldJobRow = { status: JobStatus; version: number; assigned_user_id: string | null; rule_version_id: string };

function timeProblem(at: string, now: number): 'bad_time' | null {
  const t = Date.parse(at);
  return Number.isNaN(t) || t > now + MAX_AHEAD_MS || t < now - MAX_BEHIND_MS ? 'bad_time' : null;
}

const actsFor = (principal: Principal, assignedUserId: string | null) => assignedUserId === principal.userId || principal.permissions.has('jobs.manage');

async function fieldJob(tx: Tx, jobId: string, forUpdate: boolean): Promise<FieldJobRow | null> {
  const { rows } = await tx.query<FieldJobRow>(
    `select status, version, assigned_user_id, rule_version_id from jobs.jobs where id = $1${forUpdate ? ' for update' : ''}`,
    [jobId],
  );
  return rows[0] ?? null;
}

// Progress ----------------------------------------------------------------

export type ProgressOutcome =
  | { ok: true; job: Job; applied: boolean }
  | { ok: false; reason: 'not_found' | 'not_assignee' | 'bad_time' }
  | { ok: false; reason: 'not_in_field'; status: JobStatus }
  | { ok: false; reason: 'checklist_incomplete'; missing: string[] }
  | { ok: false; reason: 'permission_denied'; permission: string };

/**
 * Moves the caller's job forward to `to`, walking any steps in between (a phone that never sent
 * "on the way" can still say "on site"). Reaching installed needs every required checklist step.
 * A job already at or past `to` is answered as it is, with applied: false; a held, cancelled or
 * rescheduled job is refused with its status, for the phone to show.
 */
export async function recordProgress(tx: Tx, principal: Principal, jobId: string, body: { to: FieldStatus; at: string }, now: number): Promise<ProgressOutcome> {
  const job = await fieldJob(tx, jobId, true);
  if (!job) return { ok: false, reason: 'not_found' };
  if (!actsFor(principal, job.assigned_user_id)) return { ok: false, reason: 'not_assignee' };
  if (timeProblem(body.at, now)) return { ok: false, reason: 'bad_time' };

  const recordMilestone = (status: JobStatus) =>
    tx.query(
      `insert into jobs.milestones (org_id, job_id, status, field_at, recorded_by)
       values ((select core.current_org_id()), $1, $2, $3, $4) on conflict (job_id, status) do nothing`,
      [jobId, status, body.at, principal.userId],
    );

  const current = rank(job.status);
  if (current < 0) return { ok: false, reason: 'not_in_field', status: job.status };
  if (current >= rank(body.to)) {
    // Already there: a repeat, or the office moved it. Keep the technician's time if none is recorded.
    if (job.status === body.to) await recordMilestone(body.to);
    return { ok: true, job: await mustGet(tx, principal, jobId), applied: false };
  }

  // Check the checklist before moving anything, so a refused jump to installed changes nothing.
  if (body.to === 'installed') {
    const missing = await missingSteps(tx, jobId, job.rule_version_id);
    if (missing.length > 0) return { ok: false, reason: 'checklist_incomplete', missing };
  }
  const lifecycle = await rules(tx);
  let version = job.version;
  for (const step of PATH.slice(current + 1, rank(body.to) + 1)) {
    const decision = decideTransition({
      from: PATH[rank(step) - 1]!,
      to: step,
      rules: lifecycle,
      permissions: principal.permissions,
      isAssignee: job.assigned_user_id === principal.userId,
    });
    if (!decision.ok) {
      if (decision.reason === 'permission_denied') return { ok: false, reason: 'permission_denied', permission: decision.permission };
      if (decision.reason === 'not_assignee') return { ok: false, reason: 'not_assignee' };
      return { ok: false, reason: 'not_in_field', status: job.status };
    }
    version = await transition(tx, jobId, step, version, step === body.to ? {} : { code: 'field_catch_up' });
    await recordMilestone(step);
  }
  return { ok: true, job: await mustGet(tx, principal, jobId), applied: true };
}

// Steps -------------------------------------------------------------------

export type StepOutcome =
  | { ok: true; step: ChecklistItem; applied: boolean }
  | { ok: false; reason: 'not_found' | 'not_assignee' | 'bad_time' | 'unknown_step' | 'wrong_input' | 'media_not_ready' | 'media_mismatch' }
  | { ok: false; reason: 'not_on_site'; status: JobStatus }
  | { ok: false; reason: 'out_of_range'; min: number; max: number; unit: string };

/**
 * Records one checklist step while the job is on site. The latest recording by the phone's clock
 * wins: a re-measured torque replaces the first, and an older recording arriving late is ignored.
 */
export async function recordStep(
  tx: Tx,
  principal: Principal,
  jobId: string,
  stepKey: string,
  body: z.output<typeof RecordStepRequest>,
  now: number,
): Promise<StepOutcome> {
  const job = await fieldJob(tx, jobId, true);
  if (!job) return { ok: false, reason: 'not_found' };
  if (!actsFor(principal, job.assigned_user_id)) return { ok: false, reason: 'not_assignee' };
  if (timeProblem(body.at, now)) return { ok: false, reason: 'bad_time' };
  const { checklist, rows } = await checklistOf(tx, jobId, job.rule_version_id);
  const step = checklist.steps.find((s) => s.key === stepKey);
  if (!step) return { ok: false, reason: 'unknown_step' };
  const existing = rows.find((r) => r.step_key === stepKey);
  const isStale = existing !== undefined && existing.field_at.getTime() >= Date.parse(body.at);

  if (job.status !== 'on_site') {
    // A late copy of a step recorded before the job moved on is not an error; anything else is.
    if (isStale) return { ok: true, step: toItem(step, existing), applied: false };
    return { ok: false, reason: 'not_on_site', status: job.status };
  }

  let value: number | null = null;
  let mediaId: string | null = null;
  if (step.kind === 'confirm') {
    if (body.done !== true) return { ok: false, reason: 'wrong_input' };
  } else if (step.kind === 'measure') {
    if (body.value === undefined) return { ok: false, reason: 'wrong_input' };
    if (body.value < step.min || body.value > step.max) return { ok: false, reason: 'out_of_range', min: step.min, max: step.max, unit: step.unit };
    value = body.value;
  } else {
    if (!body.mediaId) return { ok: false, reason: 'wrong_input' };
    const media = (await tx.query<{ kind: string; status: string }>('select kind, status from jobs.job_media where id = $1 and job_id = $2', [body.mediaId, jobId])).rows[0];
    if (!media || media.status !== 'stored') return { ok: false, reason: 'media_not_ready' };
    const wanted = step.kind === 'photo' ? step.photoKind : 'signature';
    if (media.kind !== wanted) return { ok: false, reason: 'media_mismatch' };
    mediaId = body.mediaId;
  }
  if (isStale) return { ok: true, step: toItem(step, existing), applied: false };

  const { rows: saved } = await tx.query<StepRow>(
    `insert into jobs.job_steps (org_id, job_id, step_key, kind, value, media_id, field_at, recorded_by)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7)
     on conflict (job_id, step_key) do update
       set kind = excluded.kind, value = excluded.value, media_id = excluded.media_id,
           field_at = excluded.field_at, recorded_by = excluded.recorded_by
       where jobs.job_steps.field_at < excluded.field_at
     returning step_key, kind, value, media_id, field_at, version`,
    [jobId, stepKey, step.kind, value, mediaId, body.at, principal.userId],
  );
  const row = saved[0];
  if (!row) return { ok: true, step: toItem(step, existing), applied: false };
  await emit(tx, 'job.step_recorded', { type: 'job', id: jobId }, { jobId, stepKey, kind: step.kind, version: row.version });
  return { ok: true, step: toItem(step, row), applied: true };
}

// Photos and signatures ------------------------------------------------------

type MediaRow = { id: string; job_id: string; kind: Media['kind']; status: Media['status']; content_type: string; bytes: number; taken_at: Date; storage_path: string };
const MEDIA_COLUMNS = 'id, job_id, kind, status, content_type, bytes, taken_at, storage_path';

const toMedia = (r: MediaRow, link: { url: string; expiresAt: Date } | null = null): Media => ({
  id: r.id,
  jobId: r.job_id,
  kind: r.kind,
  status: r.status,
  contentType: r.content_type,
  bytes: r.bytes,
  takenAt: r.taken_at.toISOString(),
  downloadUrl: link?.url ?? null,
  downloadExpiresAt: link ? link.expiresAt.toISOString() : null,
});

export type CreateMediaOutcome =
  | { ok: true; media: Media; upload: { method: 'PUT'; url: string; headers: Record<string, string>; expiresAt: string } }
  | { ok: false; reason: 'not_found' | 'not_assignee' | 'bad_time' | 'too_many' }
  | { ok: false; reason: 'not_in_field'; status: JobStatus };

/**
 * Opens an upload: records a pending item and returns a short-lived link the phone sends the file to.
 * Files go straight to private storage, never through the API, under <org>/jobs/<job>/<media>.<ext>.
 */
export async function createMedia(tx: Tx, principal: Principal, store: MediaStore, jobId: string, body: z.output<typeof CreateMediaRequest>, now: number): Promise<CreateMediaOutcome> {
  const job = await fieldJob(tx, jobId, true);
  if (!job) return { ok: false, reason: 'not_found' };
  if (!actsFor(principal, job.assigned_user_id)) return { ok: false, reason: 'not_assignee' };
  if (!MEDIA_STATUSES.includes(job.status)) return { ok: false, reason: 'not_in_field', status: job.status };
  if (timeProblem(body.takenAt, now)) return { ok: false, reason: 'bad_time' };
  const count = (await tx.query<{ n: number }>("select count(*)::int n from jobs.job_media where job_id = $1 and status <> 'erased'", [jobId])).rows[0]?.n ?? 0;
  if (count >= MAX_MEDIA_PER_JOB) return { ok: false, reason: 'too_many' };
  const { rows } = await tx.query<MediaRow>(
    `with n as (select core.uuid_v7() as id, core.current_org_id() as org_id)
     insert into jobs.job_media (id, org_id, job_id, kind, storage_path, taken_at, taken_by, content_type, bytes)
     select n.id, n.org_id, $1::uuid, $2, n.org_id::text || '/jobs/' || $1::uuid::text || '/' || n.id::text || '.' || $3, $4, $5, $6, $7 from n
     returning ${MEDIA_COLUMNS}`,
    [jobId, body.kind, EXTENSIONS[body.contentType] ?? 'bin', body.takenAt, principal.userId, body.contentType, body.bytes],
  );
  const row = rows[0]!;
  const link = await store.uploadUrl({ key: row.storage_path, contentType: row.content_type, bytes: row.bytes, expiresInSeconds: UPLOAD_LINK_SECONDS });
  return { ok: true, media: toMedia(row), upload: { method: 'PUT', url: link.url, headers: link.headers, expiresAt: link.expiresAt.toISOString() } };
}

export type CompleteMediaOutcome =
  | { ok: true; media: Media }
  | { ok: false; reason: 'not_found' | 'not_assignee' | 'not_uploaded' | 'size_mismatch' | 'erased' };

/** Confirms the file is in storage at the size that was signed, then marks the item stored. Safe to repeat. */
export async function completeMedia(tx: Tx, principal: Principal, store: MediaStore, jobId: string, mediaId: string): Promise<CompleteMediaOutcome> {
  const job = await fieldJob(tx, jobId, false);
  if (!job) return { ok: false, reason: 'not_found' };
  if (!actsFor(principal, job.assigned_user_id)) return { ok: false, reason: 'not_assignee' };
  const row = (await tx.query<MediaRow>(`select ${MEDIA_COLUMNS} from jobs.job_media where id = $1 and job_id = $2`, [mediaId, jobId])).rows[0];
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.status === 'erased') return { ok: false, reason: 'erased' };
  if (row.status === 'stored') return { ok: true, media: toMedia(row) };
  const object = await store.head(row.storage_path);
  if (!object) return { ok: false, reason: 'not_uploaded' };
  if (object.bytes !== row.bytes) return { ok: false, reason: 'size_mismatch' };
  const { rows } = await tx.query<MediaRow>(
    `update jobs.job_media set status = 'stored', stored_at = now() where id = $1 and status = 'pending' returning ${MEDIA_COLUMNS}`,
    [mediaId],
  );
  const stored = rows[0];
  if (!stored) return { ok: true, media: toMedia((await tx.query<MediaRow>(`select ${MEDIA_COLUMNS} from jobs.job_media where id = $1`, [mediaId])).rows[0]!) };
  await emit(tx, 'job.media_added', { type: 'job', id: jobId }, { jobId, mediaId, kind: stored.kind });
  return { ok: true, media: toMedia(stored) };
}

export type ListMediaOutcome = { ok: true; items: Media[] } | { ok: false; reason: 'not_found' | 'not_assignee' | 'not_active' };

/**
 * A job's photos and signature with short-lived view links. People who can read customers see them
 * on any job; a technician only on a job assigned to them, while it is active (as with the site).
 */
export async function listMedia(tx: Tx, principal: Principal, store: MediaStore, jobId: string): Promise<ListMediaOutcome> {
  const job = await fieldJob(tx, jobId, false);
  if (!job) return { ok: false, reason: 'not_found' };
  if (!principal.permissions.has('customers.read')) {
    if (job.assigned_user_id !== principal.userId) return { ok: false, reason: 'not_assignee' };
    if (!MEDIA_VISIBLE_TO_ASSIGNEE.includes(job.status)) return { ok: false, reason: 'not_active' };
  }
  const { rows } = await tx.query<MediaRow>(`select ${MEDIA_COLUMNS} from jobs.job_media where job_id = $1 and status <> 'erased' order by taken_at, id`, [jobId]);
  const items: Media[] = [];
  for (const r of rows) items.push(toMedia(r, r.status === 'stored' ? await store.downloadUrl(r.storage_path, VIEW_LINK_SECONDS) : null));
  return { ok: true, items };
}

/**
 * Deletes every photo and signature on a customer's jobs (erasure on request). Files go first, then the
 * rows are marked erased, so a retry after a failure deletes whatever is left. Returns how many.
 */
export async function eraseMediaForCustomer(tx: Tx, store: MediaStore, customerId: string): Promise<number> {
  const { rows } = await tx.query<{ id: string; job_id: string; storage_path: string }>(
    `select m.id, m.job_id, m.storage_path from jobs.job_media m join jobs.jobs j on j.id = m.job_id
      where j.customer_id = $1 and m.status <> 'erased' order by m.job_id, m.id`,
    [customerId],
  );
  if (rows.length === 0) return 0;
  await store.remove(rows.map((r) => r.storage_path));
  await tx.query("update jobs.job_media set status = 'erased', erased_at = now() where id = any($1::uuid[])", [rows.map((r) => r.id)]);
  const perJob = new Map<string, number>();
  for (const r of rows) perJob.set(r.job_id, (perJob.get(r.job_id) ?? 0) + 1);
  for (const [jobId, count] of perJob) await emit(tx, 'job.media_erased', { type: 'job', id: jobId }, { jobId, count });
  return rows.length;
}
