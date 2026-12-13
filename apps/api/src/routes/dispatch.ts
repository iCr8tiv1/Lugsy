import { endpoints } from '@lugsy/contracts';
import { membersWithPermission } from '@lugsy/core';
import { cancelShift, clock, createShift, createVan, listShifts, listVans, updateShift, updateVan, type ClockResult } from '@lugsy/dispatch';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

const shiftNotFound = () => new ApiError(404, 'shift.not_found', 'Shift not found');
const conflict = (what: string, current: number) =>
  new ApiError(409, `${what}.version_conflict`, `Someone else changed this ${what}`, `Current version is ${current}. Reload and try again.`);

function clocked(r: ClockResult) {
  if (r.ok) return r.shift;
  switch (r.reason) {
    case 'not_found':
      throw shiftNotFound();
    case 'version_conflict':
      throw conflict('shift', r.currentVersion);
    case 'not_your_shift':
      throw new ApiError(403, 'shift.not_yours', 'You can only clock your own shift');
    case 'outside_shift_window':
      throw new ApiError(409, 'shift.outside_window', 'Too early or too late to clock in', 'Clock in from 2 hours before the shift starts until it ends.');
    default:
      throw new ApiError(409, `shift.${r.reason}`, r.reason.replace(/_/g, ' '));
  }
}

/** Vans and shifts. */
export function dispatchRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.listVans, async (_input, ctx) => ({ items: await listVans(ctx.org().tx) }));
  // Field workers by name for dispatchers, who do not manage members and so cannot list them all.
  route(endpoints.listTechnicians, async (_input, ctx) => ({ items: await membersWithPermission(ctx.org().tx, 'jobs.work') }));
  route(endpoints.createVan, ({ body }, ctx) => createVan(ctx.org().tx, body));
  route(endpoints.updateVan, async ({ params, body }, ctx) => {
    const r = await updateVan(ctx.org().tx, params.vanId, body);
    if (r.ok) return r.van;
    if (r.reason === 'not_found') throw new ApiError(404, 'van.not_found', 'Van not found');
    if (r.reason === 'van_has_shifts') {
      throw new ApiError(409, 'van.has_shifts', 'This van has upcoming shifts', 'Move or cancel them first.', r.shiftIds.map((id) => ({ type: 'shift', id })));
    }
    throw conflict('van', r.currentVersion);
  });

  route(endpoints.listShifts, async ({ query }, ctx) => {
    const { tx, principal } = ctx.org();
    return { items: await listShifts(tx, principal, query) };
  });

  route(endpoints.createShift, async ({ body }, ctx) => {
    const r = await createShift(ctx.org().tx, body);
    if (r.ok) return r.shift;
    switch (r.reason) {
      case 'not_eligible':
        throw new ApiError(422, 'shift.not_eligible', 'That person cannot do field work here', 'Schedule an active member whose role includes jobs.work.');
      case 'van_not_available':
        throw new ApiError(409, 'van.not_available', 'That van is not in service');
      case 'overlapping_shift':
        throw new ApiError(409, 'shift.overlaps', 'This technician already has a shift in that time');
      case 'van_busy':
        throw new ApiError(409, 'van.busy', 'That van is already booked for part of that time');
    }
  });

  route(endpoints.updateShift, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await updateShift(tx, principal, params.shiftId, body);
    if (r.ok) return r.shift;
    switch (r.reason) {
      case 'not_found':
        throw shiftNotFound();
      case 'version_conflict':
        throw conflict('shift', r.currentVersion);
      case 'cancelled':
        throw new ApiError(409, 'shift.cancelled', 'This shift is cancelled');
      case 'invalid_window':
        throw new ApiError(422, 'shift.invalid_window', 'A shift must end after it starts and last at most 16 hours');
      case 'van_not_available':
        throw new ApiError(409, 'van.not_available', 'That van is not in service');
      case 'overlapping_shift':
        throw new ApiError(409, 'shift.overlaps', 'This technician already has a shift in that time');
      case 'van_busy':
        throw new ApiError(409, 'van.busy', 'That van is already booked for part of that time');
      case 'jobs_outside':
        throw new ApiError(409, 'shift.jobs_outside', 'Some jobs would fall outside the shift', 'Reschedule or reassign them first.', r.jobIds.map((id) => ({ type: 'job', id })));
      case 'van_cannot_handle':
        throw new ApiError(409, 'dispatch.van_cannot_handle', 'That van cannot handle some jobs in this shift', undefined, r.jobIds.map((id) => ({ type: 'job', id })));
    }
  });

  route(endpoints.cancelShift, async ({ params, body }, ctx) => {
    const r = await cancelShift(ctx.org().tx, params.shiftId, body.version);
    if (r.ok) return r.shift;
    switch (r.reason) {
      case 'not_found':
        throw shiftNotFound();
      case 'version_conflict':
        throw conflict('shift', r.currentVersion);
      case 'already_cancelled':
        throw new ApiError(409, 'shift.already_cancelled', 'This shift is already cancelled');
      case 'has_jobs':
        throw new ApiError(409, 'shift.has_jobs', 'Jobs are assigned in this shift', 'Reassign or reschedule them first.', r.jobIds.map((id) => ({ type: 'job', id })));
    }
  });

  route(endpoints.clockIn, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    return clocked(await clock(tx, principal, params.shiftId, body.version, 'in'));
  });
  route(endpoints.clockOut, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    return clocked(await clock(tx, principal, params.shiftId, body.version, 'out'));
  });
}
