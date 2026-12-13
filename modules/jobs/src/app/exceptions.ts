import type { JobException } from '@lugsy/contracts';
import { decodeCursor, emit, encodeCursor, type Tx } from '@lugsy/core';

/*
 * Problems on a job that need someone: tires late, a tire the catalog cannot identify, and the field
 * problems technicians report. At most one open exception of each kind per job (the database insists).
 */

type Row = { id: string; job_id: string; code: JobException['code']; status: JobException['status']; details: JobException['details']; created_at: Date; resolved_at: Date | null; version: number };
const COLUMNS = 'id, job_id, code, status, details, created_at, resolved_at, version';
const toException = (r: Row): JobException => ({
  id: r.id, jobId: r.job_id, code: r.code, status: r.status, details: r.details, createdAt: r.created_at.toISOString(), resolvedAt: r.resolved_at?.toISOString() ?? null, version: r.version,
});

/** Opens an exception, or returns the one already open with the same code. */
export async function openException(tx: Tx, jobId: string, code: JobException['code'], details: JobException['details'], openedBy: string | null = null): Promise<JobException> {
  const inserted = await tx.query<Row>(
    `insert into jobs.exceptions (org_id, job_id, code, details, opened_by) values ((select core.current_org_id()), $1, $2, $3::jsonb, $4)
     on conflict (org_id, job_id, code) where status = 'open' do nothing returning ${COLUMNS}`,
    [jobId, code, JSON.stringify(details), openedBy],
  );
  if (inserted.rows[0]) {
    const ex = toException(inserted.rows[0]);
    await emit(tx, 'job.exception_opened', { type: 'job', id: jobId }, { exceptionId: ex.id, jobId, code, status: ex.status });
    return ex;
  }
  const open = await tx.query<Row>(`select ${COLUMNS} from jobs.exceptions where job_id = $1 and code = $2 and status = 'open'`, [jobId, code]);
  return toException(open.rows[0] as Row);
}

export async function listExceptions(
  tx: Tx,
  query: { status: JobException['status']; jobId?: string | undefined; limit?: number; cursor?: string | undefined },
): Promise<{ ok: true; items: JobException[]; nextCursor: string | null } | { ok: false; reason: 'bad_cursor' }> {
  const after = decodeCursor(query.cursor);
  if (query.cursor && !after) return { ok: false, reason: 'bad_cursor' };
  const limit = query.limit ?? 100;
  const { rows } = await tx.query<Row>(
    `select ${COLUMNS} from jobs.exceptions
      where status = $1 and ($2::uuid is null or job_id = $2::uuid)
        and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
      order by created_at desc, id desc limit $5`,
    [query.status, query.jobId ?? null, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
  );
  const page = rows.slice(0, limit).map(toException);
  const last = page.at(-1);
  return { ok: true, items: page, nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null };
}

export type ResolveResult = { ok: true; exception: JobException } | { ok: false; reason: 'not_found' } | { ok: false; reason: 'not_open'; status: string } | { ok: false; reason: 'version_conflict'; currentVersion: number };

export async function resolveException(tx: Tx, exceptionId: string, body: { version: number; outcome: 'resolved' | 'dismissed' }, userId: string | null): Promise<ResolveResult> {
  const current = (await tx.query<Row>(`select ${COLUMNS} from jobs.exceptions where id = $1 for update`, [exceptionId])).rows[0];
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.status !== 'open') return { ok: false, reason: 'not_open', status: current.status };
  if (current.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: current.version };
  const { rows } = await tx.query<Row>(`update jobs.exceptions set status = $2, resolved_by = $3, resolved_at = now() where id = $1 returning ${COLUMNS}`, [exceptionId, body.outcome, userId]);
  const ex = toException(rows[0] as Row);
  await emit(tx, 'job.exception_resolved', { type: 'job', id: ex.jobId }, { exceptionId: ex.id, jobId: ex.jobId, code: ex.code, status: ex.status });
  return { ok: true, exception: ex };
}

/** Closes the open exception of a kind on a job when the cause goes away (late tires arrive). */
export async function resolveOpenException(tx: Tx, jobId: string, code: JobException['code']): Promise<void> {
  const open = (await tx.query<Row>(`select ${COLUMNS} from jobs.exceptions where job_id = $1 and code = $2 and status = 'open'`, [jobId, code])).rows[0];
  if (open) await resolveException(tx, open.id, { version: open.version, outcome: 'resolved' }, null);
}

/** Codes of the open exceptions on each of these jobs. */
export async function openExceptionCodes(tx: Tx, jobIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (jobIds.length === 0) return out;
  const { rows } = await tx.query<{ job_id: string; code: string }>("select job_id, code from jobs.exceptions where status = 'open' and job_id = any($1::uuid[]) order by created_at, code", [jobIds]);
  for (const r of rows) out.set(r.job_id, [...(out.get(r.job_id) ?? []), r.code]);
  return out;
}
