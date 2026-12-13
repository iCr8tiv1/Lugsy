import { endpoints } from '@lugsy/contracts';
import { recordPings, techDay } from '@lugsy/dispatch';
import { completeMedia, createMedia, getChecklist, listMedia, recordProgress, recordStep } from '@lugsy/jobs';
import type { ApiDeps } from '../deps';
import { ApiError } from '../errors';
import type { createRouter } from '../router';
import { fieldProgressCount, pingCount } from '../telemetry';

const jobNotFound = () => new ApiError(404, 'job.not_found', 'Job not found');
const notAssignee = () => new ApiError(403, 'job.not_assignee', 'Only the assigned technician can do this', 'Ask a dispatcher to reassign the job.');
const badTime = () =>
  new ApiError(422, 'field.bad_time', 'That time is not believable', 'Send when it happened by the phone clock: at most 5 minutes ahead of now and no more than 7 days ago.');
const incomplete = (missing: string[]) =>
  new ApiError(409, 'job.checklist_incomplete', 'The checklist is not finished', `Record these steps first: ${missing.join(', ')}.`);

/**
 * The technician's phone: the day, progress through the field statuses, the checklist, photos and
 * signatures, and GPS. Writes are safe to resend (ADR 0026): progress already made and steps already
 * recorded answer with applied: false.
 */
export function fieldRoutes(route: ReturnType<typeof createRouter>, deps: ApiDeps): void {
  route(endpoints.getTechDay, async ({ query }, ctx) => {
    const { tx, principal } = ctx.org();
    return techDay(tx, principal, query.date);
  });

  route(endpoints.recordProgress, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await recordProgress(tx, principal, params.jobId, body, deps.now());
    fieldProgressCount.add(1, { to: body.to, outcome: r.ok ? (r.applied ? 'applied' : 'repeat') : r.reason });
    if (r.ok) return { job: r.job, applied: r.applied };
    switch (r.reason) {
      case 'not_found':
        throw jobNotFound();
      case 'not_assignee':
        throw notAssignee();
      case 'bad_time':
        throw badTime();
      case 'not_in_field':
        throw new ApiError(409, 'job.not_in_field', `This job is ${r.status}`, 'It is not on its way to being worked: check with your dispatcher.');
      case 'checklist_incomplete':
        throw incomplete(r.missing);
      case 'permission_denied':
        throw new ApiError(403, 'auth.permission_denied', 'Not allowed', `Requires the ${r.permission} permission.`);
    }
  });

  route(endpoints.getChecklist, async ({ params }, ctx) => {
    const checklist = await getChecklist(ctx.org().tx, params.jobId);
    if (!checklist) throw jobNotFound();
    return checklist;
  });

  route(endpoints.recordStep, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await recordStep(tx, principal, params.jobId, params.stepKey, body, deps.now());
    if (r.ok) return { step: r.step, applied: r.applied };
    switch (r.reason) {
      case 'not_found':
        throw jobNotFound();
      case 'not_assignee':
        throw notAssignee();
      case 'bad_time':
        throw badTime();
      case 'unknown_step':
        throw new ApiError(404, 'job.unknown_step', 'This job’s checklist has no such step', 'See GET /v1/jobs/{jobId}/checklist.');
      case 'wrong_input':
        throw new ApiError(422, 'job.step_wrong_input', 'Wrong kind of answer for this step', 'Confirm steps send done: true, measure steps a value, photo and signature steps a mediaId.');
      case 'media_not_ready':
        throw new ApiError(409, 'job.media_not_ready', 'That photo has not finished uploading', 'Upload it, call complete, then record the step.');
      case 'media_mismatch':
        throw new ApiError(422, 'job.media_mismatch', 'That photo is the wrong kind for this step');
      case 'not_on_site':
        throw new ApiError(409, 'job.not_on_site', `This job is ${r.status}`, 'Checklist steps are recorded while the job is on site.');
      case 'out_of_range':
        throw new ApiError(422, 'job.step_out_of_range', 'That value is outside the allowed range', `Expected ${r.min}–${r.max} ${r.unit}.`);
    }
  });

  route(endpoints.createMedia, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await createMedia(tx, principal, deps.storage, params.jobId, body, deps.now());
    if (r.ok) return { media: r.media, upload: r.upload };
    switch (r.reason) {
      case 'not_found':
        throw jobNotFound();
      case 'not_assignee':
        throw notAssignee();
      case 'bad_time':
        throw badTime();
      case 'too_many':
        throw new ApiError(409, 'job.too_many_media', 'This job already has as many photos as it can hold');
      case 'not_in_field':
        throw new ApiError(409, 'job.not_in_field', `This job is ${r.status}`, 'Photos are added once the job is on its way.');
    }
  });

  route(endpoints.completeMedia, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await completeMedia(tx, principal, deps.storage, params.jobId, params.mediaId);
    if (r.ok) return r.media;
    switch (r.reason) {
      case 'not_found':
        throw new ApiError(404, 'job.media_not_found', 'Photo not found');
      case 'not_assignee':
        throw notAssignee();
      case 'not_uploaded':
        throw new ApiError(409, 'job.media_not_uploaded', 'The file has not arrived yet', 'Send it to the upload link first; if the link expired, start a new upload.');
      case 'size_mismatch':
        throw new ApiError(409, 'job.media_size_mismatch', 'The stored file is not the size that was declared');
      case 'erased':
        throw new ApiError(410, 'job.media_erased', 'This photo was erased');
    }
  });

  route(endpoints.listMedia, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await listMedia(tx, principal, deps.storage, params.jobId);
    if (r.ok) return { items: r.items };
    switch (r.reason) {
      case 'not_found':
        throw jobNotFound();
      case 'not_assignee':
        throw new ApiError(403, 'job.not_assignee', 'This job is not assigned to you');
      case 'not_active':
        throw new ApiError(403, 'job.not_active', 'Photos are shown to the technician only while the job is active');
    }
  });

  route(endpoints.sendPings, async ({ body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await recordPings(tx, principal, body, deps.now());
    pingCount.add(r.accepted, { outcome: 'accepted' });
    pingCount.add(r.duplicates, { outcome: 'duplicate' });
    pingCount.add(r.ignored, { outcome: 'ignored' });
    return r;
  });
}
