# 0018. The job lifecycle and who may move it

- Status: accepted
- Date: 2026-12-11

## Context
A job passes through many hands: dispatcher, technician, payments. Each move must be allowed by the
lifecycle, made by someone entitled to it, recorded, and safe against two people acting at once.

## Decision
- **The lifecycle is data** (`jobs.transitions`: from, to, permission). The database function
  `jobs.transition()` is the only way to change status (a trigger refuses anything else); it checks the
  move exists, bumps the version and writes `job.status_changed` with `from`, `to` and a reason code.
- **Who may move it is decided in the jobs module**, before calling the function: the caller's role must
  hold the move's permission. Field steps (`jobs.work`: en route, on site, installed) are for the assigned
  technician; someone with `jobs.manage` may do them on their behalf. Every job read returns
  `nextStatuses`: the moves this caller can make right now.
- **Some moves have their own door.** `assigned` happens through the assign endpoint, which records the
  technician and checks they can do field work. `paid` happens only when a payment is captured (payments
  step). Rescheduling a held job walks the lifecycle's own path, on hold → rescheduled → booked.
- **Reasons are codes, not text.** Holding, cancelling or failing needs a reason code; free text would put
  personal details into the event log (ADR 0014).
- **One job per quote**, enforced by a unique index; two dispatchers booking the same quote at once get one
  job and one clear refusal.
- **Every change locks the job row** and checks the caller's version, so concurrent edits fail cleanly
  instead of overwriting each other.

## Consequences
The lifecycle can grow (new statuses, new permissions) with a migration and no code change to the checks.
Stage 0 jobs are performed by the owning organization; partner companies working network jobs need their
own update rights and arrive with dispatch and offers.

## Revisit when
Partner companies perform jobs (network jobs), or a technician should see only their own jobs and customers.
