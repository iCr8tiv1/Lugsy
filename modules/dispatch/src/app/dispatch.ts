import type { z } from 'zod';
import type { AssignJobRequest, CreateShiftRequest, CreateVanRequest, ListShiftsQuery, RescheduleJobRequest, Shift, UpdateVanRequest, Van } from '@lugsy/contracts';
import { emit, lockFor, memberCan, type Principal, type Tx } from '@lugsy/core';
import { assignJob, assignedJobsOverlapping, getJob, rescheduleJob, type AssignResult, type RescheduleResult } from '@lugsy/jobs';

/*
 * Dispatch: vans, shifts, and the rule that a technician works a job only inside one of their shifts
 * and never two jobs at once. The database refuses overlapping shifts and double-booked vans; this
 * module refuses assignments that do not fit, holding a per-technician lock while it checks.
 */

const iso = (d: Date | null) => (d ? d.toISOString() : null);

// Vans ----------------------------------------------------------------

type VanRow = { id: string; name: string; capabilities: Van['capabilities']; status: Van['status']; version: number; created_at: Date; lat: number | null; lng: number | null };
const VAN_COLUMNS = `id, name, capabilities, status, version, created_at,
  extensions.st_y(home_point::extensions.geometry) as lat, extensions.st_x(home_point::extensions.geometry) as lng`;
const toVan = (r: VanRow): Van => ({
  id: r.id,
  name: r.name,
  capabilities: r.capabilities,
  home: r.lat === null || r.lng === null ? null : { lat: r.lat, lng: r.lng },
  status: r.status,
  version: r.version,
  createdAt: r.created_at.toISOString(),
});
const pointSql = (latParam: number, lngParam: number) =>
  `extensions.st_setsrid(extensions.st_makepoint($${lngParam}, $${latParam}), 4326)::extensions.geography`;

export async function listVans(tx: Tx): Promise<Van[]> {
  const { rows } = await tx.query<VanRow>(`select ${VAN_COLUMNS} from dispatch.vans order by name, id`);
  return rows.map(toVan);
}

export async function createVan(tx: Tx, input: z.output<typeof CreateVanRequest>): Promise<Van> {
  const { rows } = await tx.query<VanRow>(
    `insert into dispatch.vans (org_id, name, capabilities, home_point)
     values ((select core.current_org_id()), $1, $2::jsonb, case when $3::float8 is null then null else ${pointSql(3, 4)} end)
     returning ${VAN_COLUMNS}`,
    [input.name, JSON.stringify(input.capabilities), input.home?.lat ?? null, input.home?.lng ?? null],
  );
  const van = toVan(rows[0] as VanRow);
  await emit(tx, 'van.created', { type: 'van', id: van.id }, { vanId: van.id, status: van.status, version: van.version });
  return van;
}

export type VanUpdateResult =
  | { ok: true; van: Van }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number }
  | { ok: false; reason: 'van_has_shifts'; shiftIds: string[] };

export async function updateVan(tx: Tx, vanId: string, patch: z.output<typeof UpdateVanRequest>): Promise<VanUpdateResult> {
  // A van going out of service must not leave upcoming shifts pointing at it.
  if (patch.status !== undefined && patch.status !== 'active') {
    const upcoming = await tx.query<{ id: string }>(
      'select id from dispatch.shifts where van_id = $1 and cancelled_at is null and planned_end > now() order by planned_start',
      [vanId],
    );
    if (upcoming.rows.length > 0) return { ok: false, reason: 'van_has_shifts', shiftIds: upcoming.rows.map((r) => r.id) };
  }
  const values: unknown[] = [vanId, patch.version];
  const sets: string[] = [];
  if (patch.name !== undefined) sets.push(`name = $${values.push(patch.name)}`);
  if (patch.capabilities !== undefined) sets.push(`capabilities = $${values.push(JSON.stringify(patch.capabilities))}::jsonb`);
  if (patch.status !== undefined) sets.push(`status = $${values.push(patch.status)}`);
  if ('home' in patch) {
    if (patch.home === null || patch.home === undefined) sets.push('home_point = null');
    else {
      values.push(patch.home.lat, patch.home.lng);
      sets.push(`home_point = ${pointSql(values.length - 1, values.length)}`);
    }
  }
  const { rows } = await tx.query<VanRow>(`update dispatch.vans set ${sets.join(', ')} where id = $1 and version = $2 returning ${VAN_COLUMNS}`, values);
  const row = rows[0];
  if (!row) {
    const cur = await tx.query<{ version: number }>('select version from dispatch.vans where id = $1', [vanId]);
    const v = cur.rows[0]?.version;
    return v === undefined ? { ok: false, reason: 'not_found' } : { ok: false, reason: 'version_conflict', currentVersion: v };
  }
  const van = toVan(row);
  await emit(tx, 'van.updated', { type: 'van', id: van.id }, { vanId: van.id, status: van.status, version: van.version });
  return { ok: true, van };
}

// Shifts --------------------------------------------------------------

type ShiftRow = {
  id: string; user_id: string; van_id: string | null; planned_start: Date; planned_end: Date; clock_in_at: Date | null;
  clock_out_at: Date | null; cancelled_at: Date | null; version: number; created_at: Date;
};
const SHIFT_COLUMNS = 'id, user_id, van_id, planned_start, planned_end, clock_in_at, clock_out_at, cancelled_at, version, created_at';
const toShift = (r: ShiftRow): Shift => ({
  id: r.id,
  userId: r.user_id,
  vanId: r.van_id,
  start: r.planned_start.toISOString(),
  end: r.planned_end.toISOString(),
  clockInAt: iso(r.clock_in_at),
  clockOutAt: iso(r.clock_out_at),
  cancelledAt: iso(r.cancelled_at),
  version: r.version,
  createdAt: r.created_at.toISOString(),
});

/** Shifts overlapping [from, to). Without dispatch.view a caller sees only their own. */
export async function listShifts(tx: Tx, principal: Principal, query: z.output<typeof ListShiftsQuery>): Promise<Shift[]> {
  const canSeeAll = principal.permissions.has('dispatch.view');
  const userId = !canSeeAll || query.userId === 'me' ? principal.userId : (query.userId ?? null);
  const { rows } = await tx.query<ShiftRow>(
    `select ${SHIFT_COLUMNS} from dispatch.shifts
      where tstzrange(planned_start, planned_end) && tstzrange($1::timestamptz, $2::timestamptz)
        and ($3::uuid is null or user_id = $3::uuid)
      order by planned_start, id`,
    [query.from, query.to, userId],
  );
  return rows.map(toShift);
}

export type CreateShiftResult =
  | { ok: true; shift: Shift }
  | { ok: false; reason: 'not_eligible' | 'van_not_available' | 'overlapping_shift' | 'van_busy' };

export async function createShift(tx: Tx, input: z.output<typeof CreateShiftRequest>): Promise<CreateShiftResult> {
  if (!(await memberCan(tx, input.userId, 'jobs.work'))) return { ok: false, reason: 'not_eligible' };
  if (input.vanId) {
    const van = await tx.query<{ status: string }>('select status from dispatch.vans where id = $1', [input.vanId]);
    if (van.rows[0]?.status !== 'active') return { ok: false, reason: 'van_not_available' };
  }
  let row: ShiftRow;
  try {
    const { rows } = await tx.query<ShiftRow>(
      `insert into dispatch.shifts (org_id, user_id, van_id, planned_start, planned_end)
       values ((select core.current_org_id()), $1, $2, $3, $4)
       returning ${SHIFT_COLUMNS}`,
      [input.userId, input.vanId ?? null, input.start, input.end],
    );
    row = rows[0] as ShiftRow;
  } catch (e) {
    // The database's exclusion constraints decide, also for two dispatchers at the same moment.
    const err = e as { code?: string; constraint?: string };
    if (err.code === '23P01' && err.constraint === 'no_overlapping_shifts_per_technician') return { ok: false, reason: 'overlapping_shift' };
    if (err.code === '23P01' && err.constraint === 'no_double_booked_vans') return { ok: false, reason: 'van_busy' };
    throw e;
  }
  const shift = toShift(row);
  await emit(tx, 'shift.created', { type: 'shift', id: shift.id }, { shiftId: shift.id, userId: shift.userId, vanId: shift.vanId, start: shift.start, end: shift.end });
  return { ok: true, shift };
}

type ShiftCommon = { ok: false; reason: 'not_found' } | { ok: false; reason: 'version_conflict'; currentVersion: number };

async function lockShift(tx: Tx, shiftId: string) {
  const { rows } = await tx.query<ShiftRow>(`select ${SHIFT_COLUMNS} from dispatch.shifts where id = $1 for update`, [shiftId]);
  return rows[0] ?? null;
}

export type CancelShiftResult = { ok: true; shift: Shift } | ShiftCommon | { ok: false; reason: 'already_cancelled' } | { ok: false; reason: 'has_jobs'; jobIds: string[] };

export async function cancelShift(tx: Tx, shiftId: string, version: number): Promise<CancelShiftResult> {
  const s = await lockShift(tx, shiftId);
  if (!s) return { ok: false, reason: 'not_found' };
  if (s.version !== version) return { ok: false, reason: 'version_conflict', currentVersion: s.version };
  if (s.cancelled_at) return { ok: false, reason: 'already_cancelled' };
  await lockFor(tx, 'technician', s.user_id);
  const jobs = await assignedJobsOverlapping(tx, s.user_id, { start: s.planned_start.toISOString(), end: s.planned_end.toISOString() });
  if (jobs.length > 0) return { ok: false, reason: 'has_jobs', jobIds: jobs.map((j) => j.id) };
  const { rows } = await tx.query<ShiftRow>(`update dispatch.shifts set cancelled_at = now() where id = $1 returning ${SHIFT_COLUMNS}`, [shiftId]);
  const shift = toShift(rows[0] as ShiftRow);
  await emit(tx, 'shift.cancelled', { type: 'shift', id: shift.id }, { shiftId: shift.id, userId: shift.userId, version: shift.version });
  return { ok: true, shift };
}

export type ClockResult =
  | { ok: true; shift: Shift }
  | ShiftCommon
  | { ok: false; reason: 'not_your_shift' | 'cancelled' | 'already_clocked_in' | 'not_clocked_in' | 'already_clocked_out' };

/** Clock in or out of a shift: the technician's own, or anyone's for someone who manages dispatch. */
export async function clock(tx: Tx, principal: Principal, shiftId: string, version: number, action: 'in' | 'out'): Promise<ClockResult> {
  const s = await lockShift(tx, shiftId);
  if (!s) return { ok: false, reason: 'not_found' };
  if (s.user_id !== principal.userId && !principal.permissions.has('dispatch.manage')) return { ok: false, reason: 'not_your_shift' };
  if (s.version !== version) return { ok: false, reason: 'version_conflict', currentVersion: s.version };
  if (s.cancelled_at) return { ok: false, reason: 'cancelled' };
  if (action === 'in' && s.clock_in_at) return { ok: false, reason: 'already_clocked_in' };
  if (action === 'out' && !s.clock_in_at) return { ok: false, reason: 'not_clocked_in' };
  if (action === 'out' && s.clock_out_at) return { ok: false, reason: 'already_clocked_out' };
  const column = action === 'in' ? 'clock_in_at' : 'clock_out_at';
  const { rows } = await tx.query<ShiftRow>(`update dispatch.shifts set ${column} = now() where id = $1 returning ${SHIFT_COLUMNS}`, [shiftId]);
  const shift = toShift(rows[0] as ShiftRow);
  await emit(tx, action === 'in' ? 'shift.clocked_in' : 'shift.clocked_out', { type: 'shift', id: shift.id }, { shiftId: shift.id, userId: shift.userId, version: shift.version });
  return { ok: true, shift };
}

// Capacity ------------------------------------------------------------

export type Availability =
  | { ok: true; shiftId: string; vanId: string | null }
  | { ok: false; reason: 'no_shift' }
  | { ok: false; reason: 'busy'; jobIds: string[] };

/**
 * Can this technician take a job in this window? One non-cancelled shift must cover the whole window,
 * and none of their other active jobs may overlap it. Call with the technician's lock held.
 */
export async function availability(tx: Tx, userId: string, window: { start: string; end: string }, exceptJobId: string | null): Promise<Availability> {
  const { rows } = await tx.query<{ id: string; van_id: string | null }>(
    `select id, van_id from dispatch.shifts
      where user_id = $1 and cancelled_at is null and planned_start <= $2::timestamptz and planned_end >= $3::timestamptz
      order by planned_start limit 1`,
    [userId, window.start, window.end],
  );
  const shift = rows[0];
  if (!shift) return { ok: false, reason: 'no_shift' };
  const busy = await assignedJobsOverlapping(tx, userId, window, exceptJobId);
  if (busy.length > 0) return { ok: false, reason: 'busy', jobIds: busy.map((j) => j.id) };
  return { ok: true, shiftId: shift.id, vanId: shift.van_id };
}

type CapacityRefusal = { ok: false; reason: 'no_shift' } | { ok: false; reason: 'busy'; jobIds: string[] };

/** Assigns a technician only if they are on shift for the whole window and free. */
export async function assignTechnician(
  tx: Tx,
  principal: Principal,
  jobId: string,
  body: z.output<typeof AssignJobRequest>,
): Promise<AssignResult | CapacityRefusal> {
  const job = await getJob(tx, principal, jobId);
  if (!job) return { ok: false, reason: 'not_found' };
  if (job.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: job.version };
  if (!(await memberCan(tx, body.userId, 'jobs.work'))) return { ok: false, reason: 'assignee_not_eligible' };
  await lockFor(tx, 'technician', body.userId);
  const fit = await availability(tx, body.userId, job.window, jobId);
  if (!fit.ok) return fit;
  return assignJob(tx, principal, jobId, body, { vanId: fit.vanId });
}

const ASSIGNABLE = new Set(['booked', 'tires_received', 'assigned']);

/**
 * Moves a job to a new window. Its technician (or `assignTo`) must be on shift and free in the new
 * window; the job keeps or gets that technician, and the van of the covering shift.
 */
export async function rescheduleWithCapacity(
  tx: Tx,
  principal: Principal,
  jobId: string,
  body: z.output<typeof RescheduleJobRequest>,
): Promise<RescheduleResult | AssignResult | CapacityRefusal> {
  const job = await getJob(tx, principal, jobId);
  if (!job) return { ok: false, reason: 'not_found' };
  if (job.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: job.version };
  const technician = body.assignTo ?? job.assignedUserId;
  let vanId: string | null = null;
  if (technician) {
    if (body.assignTo && !(await memberCan(tx, body.assignTo, 'jobs.work'))) return { ok: false, reason: 'assignee_not_eligible' };
    await lockFor(tx, 'technician', technician);
    const fit = await availability(tx, technician, body.window, jobId);
    if (!fit.ok) return fit;
    vanId = fit.vanId;
  }
  const moved = await rescheduleJob(tx, principal, jobId, { version: body.version, window: body.window });
  if (!moved.ok || !technician || !ASSIGNABLE.has(moved.job.status)) return moved;
  return assignJob(tx, principal, jobId, { version: moved.job.version, userId: technician }, { vanId });
}
