import type { Checklist, ChecklistItem, ChecklistStep, JobChecklist } from '@lugsy/contracts';
import { checklistForRuleSet } from '@lugsy/catalog';
import type { Tx } from '@lugsy/core';

/*
 * A job's checklist: the steps frozen in the rule set it was booked under (ADR 0026), and what the
 * technician has recorded. Shared by field work and the transitions endpoint, which both refuse to
 * mark a job installed while a required step is missing.
 */

export type StepRow = { step_key: string; kind: ChecklistStep['kind']; value: string | null; media_id: string | null; field_at: Date; version: number };

export function toItem(step: ChecklistStep, row: StepRow | undefined): ChecklistItem {
  return {
    key: step.key,
    label: step.label,
    kind: step.kind,
    required: step.required,
    unit: step.kind === 'measure' ? step.unit : null,
    min: step.kind === 'measure' ? step.min : null,
    max: step.kind === 'measure' ? step.max : null,
    photoKind: step.kind === 'photo' ? step.photoKind : null,
    done: row !== undefined,
    value: row?.value != null ? Number(row.value) : null,
    mediaId: row?.media_id ?? null,
    at: row ? row.field_at.toISOString() : null,
    version: row?.version ?? 0,
  };
}

export async function checklistOf(tx: Tx, jobId: string, ruleVersionId: string): Promise<{ checklist: Checklist; rows: StepRow[] }> {
  const checklist = (await checklistForRuleSet(tx, ruleVersionId)) ?? { steps: [] };
  const { rows } = await tx.query<StepRow>('select step_key, kind, value, media_id, field_at, version from jobs.job_steps where job_id = $1', [jobId]);
  return { checklist, rows };
}

function summarize(jobId: string, checklist: Checklist, rows: StepRow[]): JobChecklist {
  const byKey = new Map(rows.map((r) => [r.step_key, r]));
  const items = checklist.steps.map((s) => toItem(s, byKey.get(s.key)));
  const missing = items.filter((i) => i.required && !i.done).map((i) => i.key);
  return { jobId, items, complete: missing.length === 0, missing };
}

/** The job's checklist and what has been recorded, or null when the job is not visible. */
export async function getChecklist(tx: Tx, jobId: string): Promise<JobChecklist | null> {
  const { rows } = await tx.query<{ rule_version_id: string }>('select rule_version_id from jobs.jobs where id = $1', [jobId]);
  const job = rows[0];
  if (!job) return null;
  const { checklist, rows: steps } = await checklistOf(tx, jobId, job.rule_version_id);
  return summarize(jobId, checklist, steps);
}

/** Required and recorded step counts for several jobs (the technician's day). */
export async function checklistProgress(tx: Tx, jobIds: readonly string[]): Promise<Map<string, { required: number; done: number }>> {
  const out = new Map<string, { required: number; done: number }>();
  for (const jobId of jobIds) {
    const c = await getChecklist(tx, jobId);
    if (c) out.set(jobId, { required: c.items.filter((i) => i.required).length, done: c.items.filter((i) => i.required && i.done).length });
  }
  return out;
}

/** Keys of the required steps not yet recorded; empty when the job may be marked installed. */
export async function missingSteps(tx: Tx, jobId: string, ruleVersionId: string): Promise<string[]> {
  const { checklist, rows } = await checklistOf(tx, jobId, ruleVersionId);
  return summarize(jobId, checklist, rows).missing;
}
