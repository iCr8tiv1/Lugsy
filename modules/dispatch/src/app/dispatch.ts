import type { z } from 'zod';
import type {
  AssignJobRequest,
  Candidate,
  CreateShiftRequest,
  CreateVanRequest,
  Job,
  ListShiftsQuery,
  RescheduleJobRequest,
  Shift,
  UpdateShiftRequest,
  UpdateVanRequest,
  Van,
} from '@lugsy/contracts';
import { getJobSite } from '@lugsy/booking';
import { emit, lockFor, memberCan, membersWithPermission, type Principal, type Tx } from '@lugsy/core';
import { assignJob, assignedJobsOverlapping, assignedJobsOverlappingFor, getJob, rescheduleJob, updateVanForJobs, type AssignResult, type RescheduleResult } from '@lugsy/jobs';
import { largestRim, vanHandles } from '../domain/fit';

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
  | { ok: false; reason: 'not_your_shift' | 'cancelled' | 'already_clocked_in' | 'not_clocked_in' | 'already_clocked_out' | 'outside_shift_window' };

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
  if (action === 'in') {
    // Clock in from two hours before the shift until it ends, not days ahead or after the fact.
    const w = await tx.query<{ ok: boolean }>("select now() >= $1::timestamptz - interval '2 hours' and now() <= $2::timestamptz as ok", [
      s.planned_start,
      s.planned_end,
    ]);
    if (!w.rows[0]?.ok) return { ok: false, reason: 'outside_shift_window' };
  }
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
  | { ok: false; reason: 'van_cannot_handle'; shiftId: string; vanId: string; maxRimIn: number; rimInches: number }
  | { ok: false; reason: 'busy'; jobIds: string[]; shiftId: string; vanId: string | null };

/**
 * Can this technician take a job in this window? One non-cancelled shift must cover the whole window,
 * that shift's van must handle the job's wheel size (when both are known), and none of their other
 * active jobs may overlap it. Call with the technician's lock held when you are about to assign.
 */
export async function availability(
  tx: Tx,
  userId: string,
  window: { start: string; end: string },
  exceptJobId: string | null,
  rimInches: number | null = null,
): Promise<Availability> {
  const { rows } = await tx.query<{ id: string; van_id: string | null; capabilities: { maxRimIn?: number } | null }>(
    `select s.id, s.van_id, v.capabilities from dispatch.shifts s
       left join dispatch.vans v on v.id = s.van_id
      where s.user_id = $1 and s.cancelled_at is null and s.planned_start <= $2::timestamptz and s.planned_end >= $3::timestamptz
      order by s.planned_start limit 1`,
    [userId, window.start, window.end],
  );
  const shift = rows[0];
  if (!shift) return { ok: false, reason: 'no_shift' };
  if (shift.van_id && !vanHandles(shift.capabilities, rimInches)) {
    return { ok: false, reason: 'van_cannot_handle', shiftId: shift.id, vanId: shift.van_id, maxRimIn: shift.capabilities?.maxRimIn ?? 0, rimInches: rimInches ?? 0 };
  }
  const busy = await assignedJobsOverlapping(tx, userId, window, exceptJobId);
  if (busy.length > 0) return { ok: false, reason: 'busy', jobIds: busy.map((j) => j.id), shiftId: shift.id, vanId: shift.van_id };
  return { ok: true, shiftId: shift.id, vanId: shift.van_id };
}

/** The largest wheel on the job's vehicle, from its recorded tire sizes. */
async function jobRim(tx: Tx, job: Pick<Job, 'customerId' | 'vehicleId' | 'locationId'>): Promise<number | null> {
  const site = await getJobSite(tx, { customerId: job.customerId, vehicleId: job.vehicleId, locationId: job.locationId });
  return largestRim(site?.vehicle?.frontTireSize, site?.vehicle?.rearTireSize);
}

type CapacityRefusal = Exclude<Availability, { ok: true }>;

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
  const fit = await availability(tx, body.userId, job.window, jobId, await jobRim(tx, job));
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
    const fit = await availability(tx, technician, body.window, jobId, await jobRim(tx, job));
    if (!fit.ok) return fit;
    vanId = fit.vanId;
  }
  const moved = await rescheduleJob(tx, principal, jobId, { version: body.version, window: body.window });
  if (!moved.ok || !technician || !ASSIGNABLE.has(moved.job.status)) return moved;
  return assignJob(tx, principal, jobId, { version: moved.job.version, userId: technician }, { vanId });
}

// Shift edits ---------------------------------------------------------

export type UpdateShiftResult =
  | { ok: true; shift: Shift }
  | ShiftCommon
  | { ok: false; reason: 'cancelled' | 'invalid_window' | 'van_not_available' | 'overlapping_shift' | 'van_busy' }
  | { ok: false; reason: 'jobs_outside'; jobIds: string[] }
  | { ok: false; reason: 'van_cannot_handle'; jobIds: string[] };

const SIXTEEN_HOURS = 16 * 3_600_000;

/**
 * Moves, extends, shortens or re-vans a shift. Every job assigned inside it must still fit in the new
 * times and on the new van; those jobs move to the new van with it.
 */
export async function updateShift(tx: Tx, principal: Principal, shiftId: string, patch: z.output<typeof UpdateShiftRequest>): Promise<UpdateShiftResult> {
  const s = await lockShift(tx, shiftId);
  if (!s) return { ok: false, reason: 'not_found' };
  if (s.version !== patch.version) return { ok: false, reason: 'version_conflict', currentVersion: s.version };
  if (s.cancelled_at) return { ok: false, reason: 'cancelled' };
  const start = patch.start ?? s.planned_start.toISOString();
  const end = patch.end ?? s.planned_end.toISOString();
  const length = Date.parse(end) - Date.parse(start);
  if (!(length > 0 && length <= SIXTEEN_HOURS)) return { ok: false, reason: 'invalid_window' };
  const vanId = 'vanId' in patch ? (patch.vanId ?? null) : s.van_id;
  const vanChanged = vanId !== s.van_id;
  let capabilities: { maxRimIn?: number } | null = null;
  if (vanChanged && vanId) {
    const van = await tx.query<{ status: string; capabilities: { maxRimIn?: number } }>('select status, capabilities from dispatch.vans where id = $1', [vanId]);
    if (van.rows[0]?.status !== 'active') return { ok: false, reason: 'van_not_available' };
    capabilities = van.rows[0].capabilities;
  }

  await lockFor(tx, 'technician', s.user_id);
  const inside = await assignedJobsOverlapping(tx, s.user_id, { start: s.planned_start.toISOString(), end: s.planned_end.toISOString() });
  const outside = inside.filter((j) => Date.parse(j.start) < Date.parse(start) || Date.parse(j.end) > Date.parse(end));
  if (outside.length > 0) return { ok: false, reason: 'jobs_outside', jobIds: outside.map((j) => j.id) };
  if (vanChanged && vanId) {
    const unfit: string[] = [];
    for (const j of inside) {
      const job = await getJob(tx, principal, j.id);
      if (job && !vanHandles(capabilities, await jobRim(tx, job))) unfit.push(j.id);
    }
    if (unfit.length > 0) return { ok: false, reason: 'van_cannot_handle', jobIds: unfit };
  }

  let row: ShiftRow;
  try {
    const { rows } = await tx.query<ShiftRow>(
      `update dispatch.shifts set planned_start = $2, planned_end = $3, van_id = $4 where id = $1 returning ${SHIFT_COLUMNS}`,
      [shiftId, start, end, vanId],
    );
    row = rows[0] as ShiftRow;
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    if (err.code === '23P01' && err.constraint === 'no_overlapping_shifts_per_technician') return { ok: false, reason: 'overlapping_shift' };
    if (err.code === '23P01' && err.constraint === 'no_double_booked_vans') return { ok: false, reason: 'van_busy' };
    throw e;
  }
  if (vanChanged) await updateVanForJobs(tx, inside.map((j) => j.id), vanId);
  const shift = toShift(row);
  await emit(tx, 'shift.updated', { type: 'shift', id: shift.id }, {
    shiftId: shift.id,
    userId: shift.userId,
    vanId: shift.vanId,
    start: shift.start,
    end: shift.end,
    version: shift.version,
  });
  return { ok: true, shift };
}

// Candidates ----------------------------------------------------------

/**
 * Everyone who does field work, whether they could take this job now, and why not: no shift covering
 * the window, their van cannot handle the wheel, or another job overlaps. Available people first.
 */
export async function candidatesFor(tx: Tx, principal: Principal, jobId: string): Promise<Candidate[] | null> {
  const job = await getJob(tx, principal, jobId);
  if (!job) return null;
  const rim = await jobRim(tx, job);
  const people = await membersWithPermission(tx, 'jobs.work');
  // Two queries for the whole team, not two per person: the panel stays quick for a fleet of hundreds.
  // The rules are availability()'s, applied to each person's rows.
  const ids = people.map((p) => p.userId);
  const shifts = new Map<string, { id: string; van_id: string | null; capabilities: { maxRimIn?: number } | null }>();
  if (ids.length > 0) {
    const { rows } = await tx.query<{ user_id: string; id: string; van_id: string | null; capabilities: { maxRimIn?: number } | null }>(
      `select distinct on (s.user_id) s.user_id, s.id, s.van_id, v.capabilities from dispatch.shifts s
         left join dispatch.vans v on v.id = s.van_id
        where s.user_id = any($1::uuid[]) and s.cancelled_at is null and s.planned_start <= $2::timestamptz and s.planned_end >= $3::timestamptz
        order by s.user_id, s.planned_start`,
      [ids, job.window.start, job.window.end],
    );
    for (const r of rows) shifts.set(r.user_id, r);
  }
  const busy = await assignedJobsOverlappingFor(tx, ids.filter((id) => shifts.has(id)), job.window, job.id);
  const out: Candidate[] = [];
  for (const person of people) {
    const shift = shifts.get(person.userId);
    const a: Availability = !shift
      ? { ok: false, reason: 'no_shift' }
      : shift.van_id && !vanHandles(shift.capabilities, rim)
        ? { ok: false, reason: 'van_cannot_handle', shiftId: shift.id, vanId: shift.van_id, maxRimIn: shift.capabilities?.maxRimIn ?? 0, rimInches: rim ?? 0 }
        : (busy.get(person.userId)?.length ?? 0) > 0
          ? { ok: false, reason: 'busy', jobIds: busy.get(person.userId)!.map((j) => j.id), shiftId: shift.id, vanId: shift.van_id }
          : { ok: true, shiftId: shift.id, vanId: shift.van_id };
    out.push({
      userId: person.userId,
      name: person.name,
      available: a.ok,
      reason: a.ok ? null : a.reason,
      shiftId: a.ok || a.reason !== 'no_shift' ? a.shiftId : null,
      vanId: a.ok || a.reason !== 'no_shift' ? a.vanId : null,
      busyWith: !a.ok && a.reason === 'busy' ? a.jobIds : [],
      current: job.assignedUserId === person.userId,
    });
  }
  return out.sort((x, y) => Number(y.available) - Number(x.available) || x.name.localeCompare(y.name));
}
