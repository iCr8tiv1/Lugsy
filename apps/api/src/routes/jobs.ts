import { jobListLabels } from '@lugsy/booking';
import { endpoints } from '@lugsy/contracts';
import { memberDisplayNames } from '@lugsy/core';
import { assignTechnician, candidatesFor, rescheduleWithCapacity, type Availability } from '@lugsy/dispatch';
import { createJob, getJob, getJobSite, listJobs, transitionJob } from '@lugsy/jobs';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

const jobNotFound = () => new ApiError(404, 'job.not_found', 'Job not found');
function capacity(r: Exclude<Availability, { ok: true }>): ApiError {
  switch (r.reason) {
    case 'no_shift':
      return new ApiError(409, 'dispatch.no_shift', 'That technician has no shift covering this window', 'Schedule a shift first, or pick someone who is on (see candidates).');
    case 'van_cannot_handle':
      return new ApiError(409, 'dispatch.van_cannot_handle', 'The van on that shift cannot handle this job’s wheels', `The job needs ${r.rimInches}-inch wheels; the van handles up to ${r.maxRimIn}.`, [{ type: 'van', id: r.vanId }]);
    case 'busy':
      return new ApiError(409, 'dispatch.technician_busy', 'That technician already has a job in this window', undefined, r.jobIds.map((id) => ({ type: 'job', id })));
  }
}
const conflict = (current: number) =>
  new ApiError(409, 'job.version_conflict', 'Someone else changed this job', `Current version is ${current}. Reload and try again.`);

/** Jobs: booked from accepted quotes, assigned, worked, held, rescheduled, cancelled. */
export function jobRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.createJob, async ({ body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await createJob(tx, principal, body);
    if (r.ok) return r.job;
    switch (r.reason) {
      case 'quote_not_found':
        throw new ApiError(404, 'quote.not_found', 'Quote not found');
      case 'quote_not_accepted':
        throw new ApiError(409, 'quote.not_accepted', `This quote is ${r.status}`, 'Only an accepted quote can be booked.');
      case 'quote_already_booked':
        throw new ApiError(409, 'job.quote_already_booked', 'This quote is already booked', undefined, r.jobId ? [{ type: 'job', id: r.jobId }] : undefined);
      case 'customer_not_found':
        throw new ApiError(404, 'customer.not_found', 'Customer not found');
      case 'vehicle_required':
        throw new ApiError(422, 'job.vehicle_required', 'Choose the vehicle', 'The quote has no vehicle; send vehicleId.');
      case 'vehicle_not_found':
        throw new ApiError(404, 'vehicle.not_found', 'That vehicle is not one of this customer’s current vehicles');
      case 'location_not_found':
        throw new ApiError(404, 'location.not_found', 'That location is not one of this customer’s current locations');
      case 'window_in_past':
        throw new ApiError(422, 'job.window_in_past', 'The time window has already passed');
    }
  });

  route(endpoints.getJob, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    const job = await getJob(tx, principal, params.jobId);
    if (!job) throw jobNotFound();
    return job;
  });

  route(endpoints.listJobs, async ({ query }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await listJobs(tx, principal, query);
    if (!r.ok) throw new ApiError(400, 'request.bad_cursor', 'That cursor is not valid', 'Use nextCursor from a previous page.');
    // A list is scanned by who and where: names come from booking and core through their public
    // interfaces, two set-based reads per page, never one per job.
    const unique = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => x !== null))];
    // One transaction runs one query at a time, so these are sequential on purpose.
    const labels = await jobListLabels(tx, { customerIds: unique(r.items.map((j) => j.customerId)), locationIds: unique(r.items.map((j) => j.locationId)) });
    const assignees = await memberDisplayNames(tx, unique(r.items.map((j) => j.assignedUserId)));
    const items = r.items.map((j) => ({
      ...j,
      customerName: labels.customers.get(j.customerId) ?? null,
      city: labels.cities.get(j.locationId) ?? null,
      assigneeName: j.assignedUserId ? (assignees.get(j.assignedUserId) ?? null) : null,
    }));
    return { items, nextCursor: r.nextCursor };
  });

  route(endpoints.transitionJob, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await transitionJob(tx, principal, params.jobId, body);
    if (r.ok) return r.job;
    switch (r.reason) {
      case 'not_found':
        throw jobNotFound();
      case 'version_conflict':
        throw conflict(r.currentVersion);
      case 'not_allowed':
        throw new ApiError(409, 'job.transition_not_allowed', `A job cannot go from ${r.from} to ${r.to}`, 'See nextStatuses on the job.');
      case 'reserved':
        throw new ApiError(409, 'job.transition_reserved', 'This status is not set here', r.detail);
      case 'permission_denied':
        throw new ApiError(403, 'auth.permission_denied', 'Not allowed', `Requires the ${r.permission} permission.`);
      case 'not_assignee':
        throw new ApiError(403, 'job.not_assignee', 'Only the assigned technician can do this', 'Ask a dispatcher to reassign the job.');
      case 'checklist_incomplete':
        throw new ApiError(409, 'job.checklist_incomplete', 'The checklist is not finished', `Record these steps first: ${r.missing.join(', ')}. A manager can mark it installed with reason checklist_waived.`);
    }
  });

  route(endpoints.getJobSite, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await getJobSite(tx, principal, params.jobId);
    if (r.ok) return r.site;
    if (r.reason === 'not_found') throw jobNotFound();
    if (r.reason === 'not_assignee') throw new ApiError(403, 'job.not_assignee', 'Only the assigned technician can see this job’s customer');
    throw new ApiError(403, 'job.not_active', 'This job is no longer active', 'Its customer details are no longer shown to the technician.');
  });

  route(endpoints.getJobCandidates, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    const items = await candidatesFor(tx, principal, params.jobId);
    if (!items) throw jobNotFound();
    return { items };
  });

  route(endpoints.assignJob, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await assignTechnician(tx, principal, params.jobId, body);
    if (r.ok) return r.job;
    switch (r.reason) {
      case 'no_shift':
      case 'busy':
      case 'van_cannot_handle':
        throw capacity(r);
      case 'not_found':
        throw jobNotFound();
      case 'version_conflict':
        throw conflict(r.currentVersion);
      case 'not_assignable':
        throw new ApiError(409, 'job.not_assignable', `A ${r.status} job cannot be assigned`);
      case 'assignee_not_eligible':
        throw new ApiError(422, 'job.assignee_not_eligible', 'That person cannot do field work here', 'Assign an active member whose role includes jobs.work.');
    }
  });

  route(endpoints.rescheduleJob, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await rescheduleWithCapacity(tx, principal, params.jobId, body);
    if (r.ok) return r.job;
    switch (r.reason) {
      case 'no_shift':
      case 'busy':
      case 'van_cannot_handle':
        throw capacity(r);
      case 'not_assignable':
        throw new ApiError(409, 'job.not_assignable', `A ${r.status} job cannot be assigned`);
      case 'assignee_not_eligible':
        throw new ApiError(422, 'job.assignee_not_eligible', 'That person cannot do field work here');
      case 'not_found':
        throw jobNotFound();
      case 'version_conflict':
        throw conflict(r.currentVersion);
      case 'not_reschedulable':
        throw new ApiError(409, 'job.not_reschedulable', `A ${r.status} job cannot be rescheduled`);
      case 'window_in_past':
        throw new ApiError(422, 'job.window_in_past', 'The time window has already passed');
    }
  });
}
