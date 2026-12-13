import { endpoints } from '@lugsy/contracts';
import { trackJob } from '@lugsy/dispatch';
import { getJob, trackingTarget } from '@lugsy/jobs';
import { listJobMessages } from '@lugsy/messages';
import type { ApiDeps } from '../deps';
import { ApiError } from '../errors';
import type { createRouter } from '../router';
import { trackingViews } from '../telemetry';

const linkNotFound = () => new ApiError(404, 'tracking.not_found', 'This tracking link is not active', 'It may have expired after the job finished. Contact the company that booked it.');

/** The customer's tracking page (no sign-in) and what the customer was sent (ADR 0028). */
export function trackingRoutes(route: ReturnType<typeof createRouter>, deps: ApiDeps): void {
  route(endpoints.getTracking, async ({ params }, ctx) => {
    // The link alone names the organization and job; nothing from the request is trusted beyond it.
    const target = await deps.tenancy.forPublic({ correlationId: ctx.correlationId }, (tx) => trackingTarget(tx, params.token));
    if (!target) {
      trackingViews.add(1, { phase: 'not_found' });
      throw linkNotFound();
    }
    const tracking = await deps.tenancy.forSystem({ orgId: target.orgId, correlationId: ctx.correlationId }, (tx) => trackJob(tx, target.jobId, new Date(deps.now())));
    if (!tracking) throw linkNotFound();
    trackingViews.add(1, { phase: tracking.phase, van: tracking.van ? 'shown' : 'none' });
    return tracking;
  });

  route(endpoints.listJobMessages, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    if (!(await getJob(tx, principal, params.jobId))) throw new ApiError(404, 'job.not_found', 'Job not found');
    return { items: await listJobMessages(tx, params.jobId) };
  });
}
