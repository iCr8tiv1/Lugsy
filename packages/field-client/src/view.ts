import type { ChecklistItem, FieldStatus, JobChecklist, TechDay } from '@lugsy/contracts';
import type { Queued } from './outbox';

/*
 * What the technician sees is the last copy from the server with everything still waiting in the
 * outbox laid over it. Tapping "On site" in a dead zone moves the screen on at once; when the queue
 * is sent and the server copy is fetched again, the overlay has nothing left to add.
 */

const FIELD_ORDER = ['assigned', 'en_route', 'on_site', 'installed', 'paid', 'closed'] as const;
const rank = (status: string) => FIELD_ORDER.indexOf(status as (typeof FIELD_ORDER)[number]);

interface ProgressInput {
  params: { jobId: string };
  body: { to: FieldStatus; at: string };
}
interface StepInput {
  params: { jobId: string; stepKey: string };
  body: { at: string; done?: true; value?: number; mediaId?: string };
}

/** The furthest field status queued for a job, if it is ahead of the given one. */
export function pendingStatus(jobId: string, current: string, queue: readonly Queued[]): string {
  let status = current;
  for (const a of queue) {
    if (a.kind !== 'call' || a.operation !== 'recordProgress') continue;
    const input = a.input as ProgressInput;
    if (input.params.jobId !== jobId) continue;
    // Only forward: a status the server already passed (the office moved it on) stays.
    if (rank(status) >= 0 && rank(input.body.to) > rank(status)) status = input.body.to;
  }
  return status;
}

/** A step recorded on the phone and not yet confirmed by the server. */
export interface PendingStep {
  key: string;
  at: string;
  value: number | null;
  /** A photo or signature waiting to upload: its file id on the phone. */
  blobId: string | null;
}

export function pendingSteps(jobId: string, queue: readonly Queued[]): Map<string, PendingStep> {
  const steps = new Map<string, PendingStep>();
  for (const a of queue) {
    if (a.kind === 'call' && a.operation === 'recordStep') {
      const input = a.input as StepInput;
      if (input.params.jobId !== jobId) continue;
      steps.set(input.params.stepKey, { key: input.params.stepKey, at: input.body.at, value: input.body.value ?? null, blobId: null });
    } else if (a.kind === 'photo' && a.jobId === jobId && a.step) {
      steps.set(a.step.key, { key: a.step.key, at: a.step.at, value: null, blobId: a.blobId });
    }
  }
  return steps;
}

export interface ChecklistView extends JobChecklist {
  items: Array<ChecklistItem & { pending: boolean; blobId: string | null }>;
}

/** The checklist with queued steps shown as done (latest phone time wins, as on the server). */
export function checklistView(server: JobChecklist, queue: readonly Queued[]): ChecklistView {
  const pending = pendingSteps(server.jobId, queue);
  const items = server.items.map((item) => {
    const p = pending.get(item.key);
    if (!p || (item.at && item.at > p.at)) return { ...item, pending: false, blobId: null };
    return { ...item, done: true, value: p.value ?? item.value, at: p.at, pending: true, blobId: p.blobId };
  });
  const missing = items.filter((i) => i.required && !i.done).map((i) => i.key);
  return { ...server, items, missing, complete: missing.length === 0 };
}

/** The day with each stop's status and checklist count moved on by what is queued. */
export function dayView(server: TechDay, queue: readonly Queued[], checklists: ReadonlyMap<string, JobChecklist>): TechDay {
  return {
    ...server,
    stops: server.stops.map((stop) => {
      const list = checklists.get(stop.jobId);
      const done = list ? checklistView(list, queue).items.filter((i) => i.required && i.done).length : stop.checklist.done;
      return { ...stop, status: pendingStatus(stop.jobId, stop.status, queue), checklist: { ...stop.checklist, done: Math.max(done, stop.checklist.done) } };
    }),
  };
}

/** The next status a technician can move a job to, or null when field work on it is over. */
export function nextFieldStatus(status: string): FieldStatus | null {
  if (status === 'assigned') return 'en_route';
  if (status === 'en_route') return 'on_site';
  if (status === 'on_site') return 'installed';
  return null;
}
