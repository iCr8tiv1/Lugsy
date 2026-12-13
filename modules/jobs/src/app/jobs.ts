import type { z } from 'zod';
import type { AssignJobRequest, CreateJobRequest, Job, JobStatus, ListJobsQuery, RescheduleJobRequest, TransitionJobRequest } from '@lugsy/contracts';
import { getCustomer, getJobSite as bookingJobSite } from '@lugsy/booking';
import { decodeCursor, emit, encodeCursor, memberCan, type Principal, type Tx } from '@lugsy/core';
import { getQuote } from '@lugsy/quote';
import { decideTransition, nextStatuses, type TransitionRule } from '../domain/transitions';
import { missingSteps } from './checklist';

/*
 * Jobs: booked from accepted quotes, then moved through their lifecycle. Status changes go only
 * through jobs.transition() in the database (a trigger refuses anything else), which also writes the
 * job.status_changed event. This module decides who may make each move before asking it to.
 */

type JobRow = {
  id: string; status: JobStatus; customer_id: string; vehicle_id: string; location_id: string; quote_id: string | null;
  window_start: Date; window_end: Date; assigned_user_id: string | null; currency: string; total_cents: string;
  version: number; created_at: Date; updated_at: Date;
};
type LineRow = {
  job_id: string; kind: Job['lines'][number]['kind']; service_code: string | null; description: string;
  quantity: string; unit_cents: string; total_cents: string; tire_product_id: string | null;
};
const COLUMNS = `id, status, customer_id, vehicle_id, location_id, quote_id, window_start, window_end, assigned_user_id,
  currency, total_cents, version, created_at, updated_at`;

/** Statuses in which a job holds its technician's time. */
export const ACTIVE_STATUSES: readonly JobStatus[] = ['booked', 'tires_ordered', 'tires_received', 'assigned', 'en_route', 'on_site', 'on_hold', 'rescheduled'];

export async function rules(tx: Tx): Promise<TransitionRule[]> {
  const { rows } = await tx.query<{ from_status: JobStatus; to_status: JobStatus; permission: string }>(
    'select from_status, to_status, permission from jobs.transitions order by from_status, to_status',
  );
  return rows.map((r) => ({ from: r.from_status, to: r.to_status, permission: r.permission }));
}

async function hydrate(tx: Tx, principal: Principal, rows: JobRow[]): Promise<Job[]> {
  if (rows.length === 0) return [];
  const [lines, lifecycle] = [
    await tx.query<LineRow>(
      `select job_id, kind, service_code, description, quantity, unit_cents, total_cents, tire_product_id
         from jobs.job_lines where job_id = any($1::uuid[]) order by job_id, position`,
      [rows.map((r) => r.id)],
    ),
    await rules(tx),
  ];
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    customerId: r.customer_id,
    vehicleId: r.vehicle_id,
    locationId: r.location_id,
    quoteId: r.quote_id,
    window: { start: r.window_start.toISOString(), end: r.window_end.toISOString() },
    assignedUserId: r.assigned_user_id,
    currency: r.currency,
    totalCents: Number(r.total_cents),
    lines: lines.rows
      .filter((l) => l.job_id === r.id)
      .map((l) => ({
        kind: l.kind,
        code: l.service_code ?? l.kind,
        description: l.description,
        quantity: Number(l.quantity),
        unitCents: Number(l.unit_cents),
        totalCents: Number(l.total_cents),
        tireProductId: l.tire_product_id,
      })),
    nextStatuses: nextStatuses({ from: r.status, rules: lifecycle, permissions: principal.permissions, isAssignee: r.assigned_user_id === principal.userId }),
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));
}

export async function mustGet(tx: Tx, principal: Principal, jobId: string): Promise<Job> {
  const job = await getJob(tx, principal, jobId);
  if (!job) throw new Error(`job ${jobId} vanished inside its own transaction`);
  return job;
}

async function windowIsAhead(tx: Tx, end: string): Promise<boolean> {
  const { rows } = await tx.query<{ ahead: boolean }>('select $1::timestamptz > now() as ahead', [end]);
  return rows[0]?.ahead === true;
}

/** Locks the job row for the rest of the transaction. */
export async function lock(tx: Tx, jobId: string) {
  const { rows } = await tx.query<{ status: JobStatus; version: number; assigned_user_id: string | null; assigned_van_id: string | null }>(
    'select status, version, assigned_user_id, assigned_van_id from jobs.jobs where id = $1 for update',
    [jobId],
  );
  return rows[0] ?? null;
}

export const transition = (tx: Tx, jobId: string, to: JobStatus, expectedVersion: number, reason: Record<string, string> = {}) =>
  tx.query<{ version: number }>('select (jobs.transition($1, $2, $3, $4::jsonb)).version as version', [jobId, to, expectedVersion, JSON.stringify(reason)]).then(
    (r) => r.rows[0]?.version ?? expectedVersion + 1,
  );

// Create --------------------------------------------------------------

export type CreateJobResult =
  | { ok: true; job: Job }
  | { ok: false; reason: 'quote_not_found' | 'customer_not_found' | 'vehicle_required' | 'vehicle_not_found' | 'location_not_found' | 'window_in_past' }
  | { ok: false; reason: 'quote_not_accepted'; status: string }
  | { ok: false; reason: 'quote_already_booked'; jobId: string | null };

export async function createJob(tx: Tx, principal: Principal, input: z.output<typeof CreateJobRequest>): Promise<CreateJobResult> {
  const r = await bookQuote(tx, input);
  return r.ok ? { ok: true, job: await mustGet(tx, principal, r.jobId) } : r;
}

export type BookQuoteResult = { ok: true; jobId: string } | Exclude<CreateJobResult, { ok: true }>;

/**
 * Books an accepted quote as a job, with no signed-in user behind it: online bookings confirmed by the
 * customer. The same checks, lines and events as createJob.
 */
export async function bookQuote(tx: Tx, input: z.output<typeof CreateJobRequest>): Promise<BookQuoteResult> {
  const quote = await getQuote(tx, input.quoteId);
  if (!quote) return { ok: false, reason: 'quote_not_found' };
  if (quote.status !== 'accepted') return { ok: false, reason: 'quote_not_accepted', status: quote.status };
  const existing = await tx.query<{ id: string }>('select id from jobs.jobs where quote_id = $1', [quote.id]);
  if (existing.rows[0]) return { ok: false, reason: 'quote_already_booked', jobId: existing.rows[0].id };

  const customer = await getCustomer(tx, quote.customerId);
  if (!customer || customer.erasedAt !== null) return { ok: false, reason: 'customer_not_found' };
  const vehicleId = input.vehicleId ?? quote.vehicleId;
  if (!vehicleId) return { ok: false, reason: 'vehicle_required' };
  if (!customer.vehicles.some((v) => v.id === vehicleId)) return { ok: false, reason: 'vehicle_not_found' };
  if (!customer.locations.some((l) => l.id === input.locationId)) return { ok: false, reason: 'location_not_found' };
  if (!(await windowIsAhead(tx, input.window.end))) return { ok: false, reason: 'window_in_past' };

  let jobId: string;
  try {
    const inserted = await tx.query<{ id: string }>(
      `insert into jobs.jobs (org_id, performer_org_id, customer_id, vehicle_id, location_id, quote_id, rule_version_id,
                              window_start, window_end, total_cents, currency)
       values ((select core.current_org_id()), (select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning id`,
      [quote.customerId, vehicleId, input.locationId, quote.id, quote.pricedWith.ruleSetId, input.window.start, input.window.end, quote.totalCents, quote.currency],
    );
    jobId = inserted.rows[0]?.id ?? '';
  } catch (e) {
    // Two bookings of one quote at the same moment: the database's one-job-per-quote rule decides.
    if ((e as { code?: string; constraint?: string }).code === '23505' && (e as { constraint?: string }).constraint === 'jobs_one_per_quote') {
      return { ok: false, reason: 'quote_already_booked', jobId: null };
    }
    throw e;
  }

  for (const [position, line] of quote.lines.entries()) {
    await tx.query(
      `insert into jobs.job_lines (org_id, job_id, position, kind, tire_product_id, service_code, description, quantity, unit_cents, total_cents)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [jobId, position, line.kind, line.tireProductId, line.code, line.description, line.quantity, line.unitCents, line.totalCents],
    );
  }
  await emit(tx, 'job.created', { type: 'job', id: jobId }, {
    jobId,
    quoteId: quote.id,
    customerId: quote.customerId,
    windowStart: new Date(input.window.start).toISOString(),
    windowEnd: new Date(input.window.end).toISOString(),
    currency: quote.currency,
    totalCents: quote.totalCents,
  });
  await transition(tx, jobId, 'booked', 1);
  return { ok: true, jobId };
}

/**
 * Every job that still needs a technician's time in [from, to): its window and who it is assigned to.
 * Online booking counts these against the technicians on shift.
 */
export async function jobsNeedingTime(tx: Tx, range: { from: string; to: string }): Promise<Array<{ start: string; end: string; assignedUserId: string | null }>> {
  const { rows } = await tx.query<{ window_start: Date; window_end: Date; assigned_user_id: string | null }>(
    `select window_start, window_end, assigned_user_id from jobs.jobs
      where status = any($1::text[]) and tstzrange(window_start, window_end) && tstzrange($2::timestamptz, $3::timestamptz)`,
    [ACTIVE_STATUSES, range.from, range.to],
  );
  return rows.map((r) => ({ start: r.window_start.toISOString(), end: r.window_end.toISOString(), assignedUserId: r.assigned_user_id }));
}

// Read ----------------------------------------------------------------

export async function getJob(tx: Tx, principal: Principal, jobId: string): Promise<Job | null> {
  const { rows } = await tx.query<JobRow>(`select ${COLUMNS} from jobs.jobs where id = $1`, [jobId]);
  return (await hydrate(tx, principal, rows))[0] ?? null;
}

export async function listJobs(
  tx: Tx,
  principal: Principal,
  query: z.output<typeof ListJobsQuery>,
): Promise<{ ok: true; items: Job[]; nextCursor: string | null } | { ok: false; reason: 'bad_cursor' }> {
  const after = decodeCursor(query.cursor);
  if (query.cursor && !after) return { ok: false, reason: 'bad_cursor' };
  const unassigned = query.assignedTo === 'none';
  const assignee = query.assignedTo === 'me' ? principal.userId : unassigned ? null : (query.assignedTo ?? null);
  const { rows } = await tx.query<JobRow>(
    `select ${COLUMNS} from jobs.jobs
      where ($1::text is null or status = $1)
        and ($2::timestamptz is null or window_start >= $2)
        and ($3::timestamptz is null or window_start < $3)
        and ($4::uuid is null or assigned_user_id = $4)
        and (not $8::boolean or assigned_user_id is null)
        and ($5::timestamptz is null or (window_start, id) > ($5::timestamptz, $6::uuid))
      order by window_start, id
      limit $7`,
    [query.status ?? null, query.from ?? null, query.to ?? null, assignee, after?.[0] ?? null, after?.[1] ?? null, query.limit + 1, unassigned],
  );
  const page = await hydrate(tx, principal, rows.slice(0, query.limit));
  const last = page.at(-1);
  return { ok: true, items: page, nextCursor: rows.length > query.limit && last ? encodeCursor(last.window.start, last.id) : null };
}

// Change --------------------------------------------------------------

type Common = { ok: false; reason: 'not_found' } | { ok: false; reason: 'version_conflict'; currentVersion: number };

export type TransitionResult =
  | { ok: true; job: Job }
  | Common
  | { ok: false; reason: 'not_allowed'; from: JobStatus; to: JobStatus }
  | { ok: false; reason: 'reserved'; detail: string }
  | { ok: false; reason: 'permission_denied'; permission: string }
  | { ok: false; reason: 'not_assignee' }
  | { ok: false; reason: 'checklist_incomplete'; missing: string[] };

export async function transitionJob(tx: Tx, principal: Principal, jobId: string, body: z.output<typeof TransitionJobRequest>): Promise<TransitionResult> {
  const row = await lock(tx, jobId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: row.version };
  const decision = decideTransition({
    from: row.status,
    to: body.to,
    rules: await rules(tx),
    permissions: principal.permissions,
    isAssignee: row.assigned_user_id === principal.userId,
  });
  if (!decision.ok) {
    if (decision.reason === 'not_allowed') return { ok: false, reason: 'not_allowed', from: row.status, to: body.to };
    return decision;
  }
  if (body.reason === 'checklist_waived') {
    // Only someone who manages jobs may skip the checklist, and only when marking a job installed.
    if (body.to !== 'installed') return { ok: false, reason: 'not_allowed', from: row.status, to: body.to };
    if (!principal.permissions.has('jobs.manage')) return { ok: false, reason: 'permission_denied', permission: 'jobs.manage' };
  } else if (body.to === 'installed') {
    const ruleVersion = (await tx.query<{ rule_version_id: string }>('select rule_version_id from jobs.jobs where id = $1', [jobId])).rows[0]!.rule_version_id;
    const missing = await missingSteps(tx, jobId, ruleVersion);
    if (missing.length > 0) return { ok: false, reason: 'checklist_incomplete', missing };
  }
  await transition(tx, jobId, body.to, row.version, body.reason ? { code: body.reason } : {});
  return { ok: true, job: await mustGet(tx, principal, jobId) };
}

export type AssignResult =
  | { ok: true; job: Job }
  | Common
  | { ok: false; reason: 'not_assignable'; status: JobStatus }
  | { ok: false; reason: 'assignee_not_eligible' };

const ASSIGNABLE: readonly JobStatus[] = ['booked', 'tires_received', 'assigned'];

/**
 * Low-level assignment: records the technician (and van) and moves a booked job to assigned. It does
 * not check shifts or overlapping jobs: call it through @lugsy/dispatch, which does.
 */
export async function assignJob(
  tx: Tx,
  principal: Principal,
  jobId: string,
  body: z.output<typeof AssignJobRequest>,
  options: { vanId?: string | null } = {},
): Promise<AssignResult> {
  const row = await lock(tx, jobId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: row.version };
  if (!ASSIGNABLE.includes(row.status)) return { ok: false, reason: 'not_assignable', status: row.status };
  if (!(await memberCan(tx, body.userId, 'jobs.work'))) return { ok: false, reason: 'assignee_not_eligible' };
  const vanId = options.vanId === undefined ? row.assigned_van_id : options.vanId;
  if (row.assigned_user_id === body.userId && row.status === 'assigned' && row.assigned_van_id === vanId) return { ok: true, job: await mustGet(tx, principal, jobId) };

  const updated = await tx.query<{ version: number }>('update jobs.jobs set assigned_user_id = $2, assigned_van_id = $3 where id = $1 returning version', [
    jobId,
    body.userId,
    vanId,
  ]);
  let version = updated.rows[0]?.version ?? row.version + 1;
  if (row.status !== 'assigned') version = await transition(tx, jobId, 'assigned', version);
  await emit(tx, 'job.assigned', { type: 'job', id: jobId }, { jobId, userId: body.userId, previousUserId: row.assigned_user_id, vanId, version });
  return { ok: true, job: await mustGet(tx, principal, jobId) };
}

export type RescheduleResult =
  | { ok: true; job: Job }
  | Common
  | { ok: false; reason: 'not_reschedulable'; status: JobStatus }
  | { ok: false; reason: 'window_in_past' };

const RESCHEDULABLE: readonly JobStatus[] = ['booked', 'tires_ordered', 'tires_received', 'assigned', 'on_hold', 'rescheduled'];

export async function rescheduleJob(tx: Tx, principal: Principal, jobId: string, body: z.output<typeof RescheduleJobRequest>): Promise<RescheduleResult> {
  const row = await lock(tx, jobId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: row.version };
  if (!RESCHEDULABLE.includes(row.status)) return { ok: false, reason: 'not_reschedulable', status: row.status };
  if (!(await windowIsAhead(tx, body.window.end))) return { ok: false, reason: 'window_in_past' };

  const updated = await tx.query<{ version: number }>('update jobs.jobs set window_start = $2, window_end = $3 where id = $1 returning version', [
    jobId,
    body.window.start,
    body.window.end,
  ]);
  let version = updated.rows[0]?.version ?? row.version + 1;
  // A held job goes back on the books through the lifecycle's own path: on hold → rescheduled → booked.
  if (row.status === 'on_hold') version = await transition(tx, jobId, 'rescheduled', version, { code: 'scheduling' });
  if (row.status === 'on_hold' || row.status === 'rescheduled') version = await transition(tx, jobId, 'booked', version, { code: 'scheduling' });
  await emit(tx, 'job.rescheduled', { type: 'job', id: jobId }, {
    jobId,
    windowStart: new Date(body.window.start).toISOString(),
    windowEnd: new Date(body.window.end).toISOString(),
    version,
  });
  return { ok: true, job: await mustGet(tx, principal, jobId) };
}

// For dispatch ----------------------------------------------------------------

/**
 * Moves active jobs to another van (or none), keeping their technician: used when a shift's van changes.
 * Each moved job records a job.assigned event with the same technician and the new van.
 */
export async function updateVanForJobs(tx: Tx, jobIds: readonly string[], vanId: string | null): Promise<number> {
  if (jobIds.length === 0) return 0;
  const { rows } = await tx.query<{ id: string; assigned_user_id: string; version: number }>(
    `update jobs.jobs set assigned_van_id = $2
      where id = any($1::uuid[]) and status = any($3::text[]) and assigned_user_id is not null
        and assigned_van_id is distinct from $2
      returning id, assigned_user_id, version`,
    [jobIds, vanId, ACTIVE_STATUSES],
  );
  for (const r of rows) {
    await emit(tx, 'job.assigned', { type: 'job', id: r.id }, { jobId: r.id, userId: r.assigned_user_id, previousUserId: r.assigned_user_id, vanId, version: r.version });
  }
  return rows.length;
}

/** A technician's active jobs whose windows overlap [start, end), other than `exceptJobId`. */
export async function assignedJobsOverlapping(
  tx: Tx,
  userId: string,
  window: { start: string; end: string },
  exceptJobId: string | null = null,
): Promise<Array<{ id: string; start: string; end: string }>> {
  const { rows } = await tx.query<{ id: string; window_start: Date; window_end: Date }>(
    `select id, window_start, window_end from jobs.jobs
      where assigned_user_id = $1 and status = any($2::text[])
        and tstzrange(window_start, window_end) && tstzrange($3::timestamptz, $4::timestamptz)
        and ($5::uuid is null or id <> $5::uuid)
      order by window_start`,
    [userId, ACTIVE_STATUSES, window.start, window.end, exceptJobId],
  );
  return rows.map((r) => ({ id: r.id, start: r.window_start.toISOString(), end: r.window_end.toISOString() }));
}

/**
 * The same as assignedJobsOverlapping, for many technicians in one query: each person's active jobs
 * overlapping the window, keyed by user id (people with none are absent). The dispatch board and the
 * assign panel ask this for a whole team at once, so its cost does not grow with the team (ADR 0032).
 */
export async function assignedJobsOverlappingFor(
  tx: Tx,
  userIds: readonly string[],
  window: { start: string; end: string },
  exceptJobId: string | null = null,
): Promise<Map<string, Array<{ id: string; start: string; end: string }>>> {
  const out = new Map<string, Array<{ id: string; start: string; end: string }>>();
  if (userIds.length === 0) return out;
  const { rows } = await tx.query<{ id: string; assigned_user_id: string; window_start: Date; window_end: Date }>(
    `select id, assigned_user_id, window_start, window_end from jobs.jobs
      where assigned_user_id = any($1::uuid[]) and status = any($2::text[])
        and tstzrange(window_start, window_end) && tstzrange($3::timestamptz, $4::timestamptz)
        and ($5::uuid is null or id <> $5::uuid)
      order by window_start, id`,
    [userIds, ACTIVE_STATUSES, window.start, window.end, exceptJobId],
  );
  for (const r of rows) {
    const list = out.get(r.assigned_user_id) ?? [];
    list.push({ id: r.id, start: r.window_start.toISOString(), end: r.window_end.toISOString() });
    out.set(r.assigned_user_id, list);
  }
  return out;
}

// Job site ----------------------------------------------------------------------

/** While a job is in these statuses its assigned technician can see who and where. */
const SITE_VISIBLE_TO_ASSIGNEE: readonly JobStatus[] = ['assigned', 'en_route', 'on_site', 'installed'];

export type JobSiteResult =
  | { ok: true; site: NonNullable<Awaited<ReturnType<typeof bookingJobSite>>> }
  | { ok: false; reason: 'not_found' | 'not_assignee' | 'not_active' };

/**
 * Customer, vehicle and location for a job. People who can read customers always see it; a technician
 * sees it only for a job assigned to them, and only while that job is active.
 */
export async function getJobSite(tx: Tx, principal: Principal, jobId: string): Promise<JobSiteResult> {
  const { rows } = await tx.query<{ status: JobStatus; customer_id: string; vehicle_id: string; location_id: string; assigned_user_id: string | null }>(
    'select status, customer_id, vehicle_id, location_id, assigned_user_id from jobs.jobs where id = $1',
    [jobId],
  );
  const job = rows[0];
  if (!job) return { ok: false, reason: 'not_found' };
  if (!principal.permissions.has('customers.read')) {
    if (job.assigned_user_id !== principal.userId) return { ok: false, reason: 'not_assignee' };
    if (!SITE_VISIBLE_TO_ASSIGNEE.includes(job.status)) return { ok: false, reason: 'not_active' };
  }
  const site = await bookingJobSite(tx, { customerId: job.customer_id, vehicleId: job.vehicle_id, locationId: job.location_id });
  return site ? { ok: true, site } : { ok: false, reason: 'not_found' };
}

// For payments ---------------------------------------------------------------

/** What payments need to know about a job: status, total, and line totals by kind. No principal needed. */
export async function jobPaymentFacts(
  tx: Tx,
  jobId: string,
): Promise<{ status: JobStatus; totalCents: number; currency: string; lines: Array<{ kind: Job['lines'][number]['kind']; totalCents: number }> } | null> {
  const { rows } = await tx.query<{ status: JobStatus; total_cents: string; currency: string }>('select status, total_cents, currency from jobs.jobs where id = $1', [jobId]);
  const job = rows[0];
  if (!job) return null;
  const lines = await tx.query<{ kind: Job['lines'][number]['kind']; total_cents: string }>('select kind, total_cents from jobs.job_lines where job_id = $1 order by position', [jobId]);
  return { status: job.status, totalCents: Number(job.total_cents), currency: job.currency, lines: lines.rows.map((l) => ({ kind: l.kind, totalCents: Number(l.total_cents) })) };
}

/**
 * Marks an installed job paid. Only the money module calls this, when a payment is captured: it is the
 * one way a job reaches "paid" (the transitions endpoint reserves it).
 */
export async function markPaid(tx: Tx, jobId: string): Promise<'paid' | 'already_paid' | 'not_installed' | 'not_found'> {
  const row = await lock(tx, jobId);
  if (!row) return 'not_found';
  if (row.status === 'paid' || row.status === 'closed') return 'already_paid';
  if (row.status !== 'installed') return 'not_installed';
  await transition(tx, jobId, 'paid', row.version, { code: 'payment_captured' });
  return 'paid';
}

/** Every job ever booked for a customer, whatever its status: erasure needs them all. */
export async function jobIdsForCustomer(tx: Tx, customerId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>('select id from jobs.jobs where customer_id = $1', [customerId]);
  return rows.map((r) => r.id);
}

// Supply ----------------------------------------------------------------

/** What supply needs for a job's tires: status, window, the van it is assigned to, and tire lines (catalog product when known). */
export async function jobSupplyFacts(
  tx: Tx,
  jobId: string,
): Promise<{ status: JobStatus; windowStart: string; vanId: string | null; tireLines: Array<{ productId: string | null; quantity: number; description: string }> } | null> {
  const job = (await tx.query<{ status: JobStatus; window_start: Date; assigned_van_id: string | null }>('select status, window_start, assigned_van_id from jobs.jobs where id = $1', [jobId])).rows[0];
  if (!job) return null;
  const lines = await tx.query<{ tire_product_id: string | null; quantity: string; description: string | null }>(
    "select tire_product_id, quantity, description from jobs.job_lines where job_id = $1 and kind = 'tire' order by position",
    [jobId],
  );
  return {
    status: job.status,
    windowStart: job.window_start.toISOString(),
    vanId: job.assigned_van_id,
    tireLines: lines.rows.map((l) => ({ productId: l.tire_product_id, quantity: Number(l.quantity), description: l.description ?? '' })),
  };
}

/** Moves a booked job to tires_ordered (a system step, from supply). Does nothing in any other status. */
export async function markTiresOrdered(tx: Tx, jobId: string): Promise<boolean> {
  const row = await lock(tx, jobId);
  if (!row || row.status !== 'booked') return false;
  await transition(tx, jobId, 'tires_ordered', row.version, { code: 'tires_ordered' });
  return true;
}

/** Moves a job waiting for tires to tires_received once they are in the hub. Does nothing otherwise. */
export async function markTiresReceived(tx: Tx, jobId: string): Promise<boolean> {
  const row = await lock(tx, jobId);
  if (!row || row.status !== 'tires_ordered') return false;
  await transition(tx, jobId, 'tires_received', row.version, { code: 'tires_received' });
  return true;
}

// Route planning ------------------------------------------------------------

/** Jobs that need a technician on a day: window in [from, to), not yet worked, with what planning needs. */
export async function jobsForPlanning(tx: Tx, range: { from: string; to: string }): Promise<
  Array<{ id: string; status: JobStatus; windowStart: string; windowEnd: string; assignedUserId: string | null; locationId: string; vehicleId: string; tireCount: number; version: number }>
> {
  const { rows } = await tx.query<{
    id: string; status: JobStatus; window_start: Date; window_end: Date; assigned_user_id: string | null; location_id: string; vehicle_id: string; tire_count: string | null; version: number;
  }>(
    `select j.id, j.status, j.window_start, j.window_end, j.assigned_user_id, j.location_id, j.vehicle_id, j.version,
            (select sum(quantity) from jobs.job_lines l where l.job_id = j.id and l.kind = 'tire') as tire_count
       from jobs.jobs j
      where j.status = any($1::text[]) and j.window_start >= $2::timestamptz and j.window_start < $3::timestamptz
      order by j.window_start, j.id`,
    [PLANNABLE, range.from, range.to],
  );
  return rows.map((r) => ({
    id: r.id, status: r.status, windowStart: r.window_start.toISOString(), windowEnd: r.window_end.toISOString(), assignedUserId: r.assigned_user_id,
    locationId: r.location_id, vehicleId: r.vehicle_id, tireCount: Number(r.tire_count ?? 0), version: r.version,
  }));
}

/** Every job with its window on a day, whatever stage it is at (for the board), except cancelled and failed. */
export async function jobsOnDay(
  tx: Tx,
  range: { from: string; to: string },
): Promise<Array<{ id: string; status: JobStatus; windowStart: string; windowEnd: string; assignedUserId: string | null; locationId: string }>> {
  const { rows } = await tx.query<{ id: string; status: JobStatus; window_start: Date; window_end: Date; assigned_user_id: string | null; location_id: string }>(
    `select id, status, window_start, window_end, assigned_user_id, location_id from jobs.jobs
      where status not in ('draft', 'cancelled', 'failed') and window_start >= $1::timestamptz and window_start < $2::timestamptz
      order by window_start, id`,
    [range.from, range.to],
  );
  return rows.map((r) => ({ id: r.id, status: r.status, windowStart: r.window_start.toISOString(), windowEnd: r.window_end.toISOString(), assignedUserId: r.assigned_user_id, locationId: r.location_id }));
}

/** Jobs a plan can route: booked and not yet started. */
const PLANNABLE: readonly JobStatus[] = ['booked', 'tires_ordered', 'tires_received', 'assigned'];

export type PlanAssignResult = { ok: true } | { ok: false; reason: 'not_found' | 'assignee_not_eligible' } | { ok: false; reason: 'not_assignable'; status: string };

/**
 * Gives a job to the technician a route plan chose, as a system step. The plan has already checked
 * the shift, the van and the timing (several jobs in one window are fine on a route); this checks the
 * job can be assigned now and the person may work jobs. A job waiting for tires waits: it is assigned
 * when they arrive.
 */
export async function assignFromPlan(tx: Tx, jobId: string, userId: string, vanId: string | null): Promise<PlanAssignResult> {
  const row = await lock(tx, jobId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (!ASSIGNABLE.includes(row.status)) return { ok: false, reason: 'not_assignable', status: row.status };
  if (!(await memberCan(tx, userId, 'jobs.work'))) return { ok: false, reason: 'assignee_not_eligible' };
  if (row.assigned_user_id === userId && row.status === 'assigned' && row.assigned_van_id === vanId) return { ok: true };
  const updated = await tx.query<{ version: number }>('update jobs.jobs set assigned_user_id = $2, assigned_van_id = $3 where id = $1 returning version', [jobId, userId, vanId]);
  let version = updated.rows[0]?.version ?? row.version + 1;
  if (row.status !== 'assigned') version = await transition(tx, jobId, 'assigned', version, { code: 'route_plan' });
  await emit(tx, 'job.assigned', { type: 'job', id: jobId }, { jobId, userId, previousUserId: row.assigned_user_id, vanId, version });
  return { ok: true };
}
