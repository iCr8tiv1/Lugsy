import { randomBytes } from 'node:crypto';
import type { JobStatus } from '@lugsy/contracts';
import { emit, type Tx } from '@lugsy/core';

/*
 * The customer's link to follow a job (ADR 0028). One per job, made the first time a message needs
 * it, and the same link every time after, so a resent message never carries a link that does not work.
 */

const newToken = () => randomBytes(24).toString('base64url');

/** The job's tracking token, made on first use. Null when the job is not in this organization. */
export async function trackingLinkFor(tx: Tx, jobId: string): Promise<string | null> {
  const job = await tx.query<{ id: string }>('select id from jobs.jobs where id = $1', [jobId]);
  if (!job.rows[0]) return null;
  const inserted = await tx.query<{ token: string }>(
    `insert into jobs.tracking_links (org_id, job_id, token)
     values ((select core.current_org_id()), $1, $2)
     on conflict (org_id, job_id) do nothing
     returning token`,
    [jobId, newToken()],
  );
  if (inserted.rows[0]) {
    await emit(tx, 'job.tracking_link_created', { type: 'job', id: jobId }, { jobId });
    return inserted.rows[0].token;
  }
  const existing = await tx.query<{ token: string }>('select token from jobs.tracking_links where job_id = $1', [jobId]);
  return existing.rows[0]?.token ?? null;
}

/** Which organization and job a link points to, for a request with no organization yet. */
export async function trackingTarget(tx: Tx, token: string): Promise<{ orgId: string; jobId: string } | null> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const { rows } = await tx.query<{ org_id: string; job_id: string }>('select org_id, job_id from jobs.tracking_target($1)', [token]);
  return rows[0] ? { orgId: rows[0].org_id, jobId: rows[0].job_id } : null;
}

export interface TrackingFacts {
  jobId: string;
  status: JobStatus;
  window: { start: string; end: string };
  assignedUserId: string | null;
  assignedVanId: string | null;
  locationId: string;
  customerId: string;
}

/** What tracking and customer messages need to know about a job. No principal: callers are system work. */
export async function trackingFacts(tx: Tx, jobId: string): Promise<TrackingFacts | null> {
  const { rows } = await tx.query<{
    id: string; status: JobStatus; window_start: Date; window_end: Date; assigned_user_id: string | null;
    assigned_van_id: string | null; location_id: string; customer_id: string;
  }>('select id, status, window_start, window_end, assigned_user_id, assigned_van_id, location_id, customer_id from jobs.jobs where id = $1', [jobId]);
  const r = rows[0];
  if (!r) return null;
  return {
    jobId: r.id,
    status: r.status,
    window: { start: r.window_start.toISOString(), end: r.window_end.toISOString() },
    assignedUserId: r.assigned_user_id,
    assignedVanId: r.assigned_van_id,
    locationId: r.location_id,
    customerId: r.customer_id,
  };
}
