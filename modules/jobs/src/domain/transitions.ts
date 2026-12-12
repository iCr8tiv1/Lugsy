import type { JobStatus } from '@lugsy/contracts';

/** One row of jobs.transitions: a move the lifecycle allows and the permission it needs. */
export interface TransitionRule {
  from: JobStatus;
  to: JobStatus;
  permission: string;
}

export type TransitionDecision =
  | { ok: true; permission: string }
  | { ok: false; reason: 'not_allowed' }
  | { ok: false; reason: 'reserved'; detail: string }
  | { ok: false; reason: 'permission_denied'; permission: string }
  | { ok: false; reason: 'not_assignee' };

/**
 * Moves the transitions endpoint never makes: "paid" comes only from a captured payment, and
 * "assigned" only from the assign endpoint, which also records who.
 */
const RESERVED: Partial<Record<JobStatus, string>> = {
  paid: 'A job becomes paid when its payment is captured.',
  assigned: 'Use the assign endpoint, which also records the technician.',
};

/**
 * Pure decision: may this caller move a job from `from` to `to`? Field work (jobs.work: en route,
 * on site, installed) is for the assigned technician; someone who manages jobs may do it for them.
 */
export function decideTransition(args: {
  from: JobStatus;
  to: JobStatus;
  rules: readonly TransitionRule[];
  permissions: ReadonlySet<string>;
  isAssignee: boolean;
}): TransitionDecision {
  const rule = args.rules.find((r) => r.from === args.from && r.to === args.to);
  if (!rule) return { ok: false, reason: 'not_allowed' };
  const reserved = RESERVED[args.to];
  if (reserved) return { ok: false, reason: 'reserved', detail: reserved };
  if (!args.permissions.has(rule.permission)) return { ok: false, reason: 'permission_denied', permission: rule.permission };
  if (rule.permission === 'jobs.work' && !args.isAssignee && !args.permissions.has('jobs.manage')) return { ok: false, reason: 'not_assignee' };
  return { ok: true, permission: rule.permission };
}

/** The statuses this caller may move the job to through the transitions endpoint. */
export function nextStatuses(args: { from: JobStatus; rules: readonly TransitionRule[]; permissions: ReadonlySet<string>; isAssignee: boolean }): JobStatus[] {
  return args.rules.filter((r) => r.from === args.from && decideTransition({ ...args, to: r.to }).ok).map((r) => r.to);
}
