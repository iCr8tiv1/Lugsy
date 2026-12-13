# 0026. Technician field work and offline sync

- Status: accepted
- Date: 2026-12-14

## Context
The technician's phone drives the job on site: on the way, on site, the checklist, photos, the customer's
signature, installed. It loses signal in garages and rural roads. The spec's acceptance test for this step
is that a job completes with the phone offline and syncs once, correctly. GPS points feed live views and
must not be kept longer than needed. Every installed tire must leave stock.

## Decision
- **Each queued action is its own request with its own Idempotency-Key**, replayed in order when the phone
  reconnects. An exact resend is answered from the idempotency store. There is no batch endpoint, because
  the existing key store already gives each action exactly-once.
- **Writes converge instead of failing when they arrive twice or late.** Every write carries `at`, when it
  happened by the phone's clock (at most 5 minutes ahead of the server, up to 7 days behind).
  - *Progress* (`POST /v1/jobs/{id}/progress`) moves the job forward to `en_route`, `on_site` or `installed`,
    walking any skipped steps (recorded with reason `field_catch_up`). A job already at or past the target
    answers with `applied: false`; a held, cancelled or rescheduled job is refused with its status.
  - *Checklist steps* (`PUT /v1/jobs/{id}/checklist/{key}`) keep the latest recording by phone time. A
    re-measured torque replaces the first; an older recording arriving late is ignored (`applied: false`).
  - The phone's times are kept in `jobs.milestones` and on each step, apart from when the server received
    them. Status still changes only through `jobs.transition()`.
- **The checklist is data in the rule set** (Service Studio), frozen with each version, so a job always
  completes against the checklist it was booked under. Steps are `confirm`, `measure` (a number in a range),
  `photo` (of a kind) and `signature`.
  - New price lists get a standard checklist unless they say otherwise. Versions saved before checklists,
    or with an empty list, ask for nothing.
  - Installed requires every required step, through progress and through the generic transitions endpoint.
    A manager may waive it with reason `checklist_waived`, which is recorded in the event.
- **Photos and signatures go straight to private storage** through short-lived signed links: 15 minutes to
  upload, 5 to view. The size and type are part of the upload signature.
  - Each file is created pending, then confirmed by checking that the object exists at the declared size.
  - Keys are `<org>/jobs/<job>/<media>.<ext>`, and the storage adapter speaks the S3 API (Signature V4),
    so any S3-compatible service works. Staging uses a Railway bucket whose credentials each service
    references directly, never copied.
  - A technician sees a job's photos only on their own job while it is active, as with the site details.
  - A customer's erasure deletes the files and marks the rows erased (consumer `jobs.forget_media`).
- **GPS is accepted only while clocked in**, on a shift with a van, from the caller's own phone. Points that
  are too rough (over 200 m), in the future, or more than a week old are dropped. Repeats are skipped by the
  trail's key, so resending a batch is safe.
  - The trail lives in daily partitions of `dispatch.van_pings`, secured like every partition.
  - The latest position per van (`dispatch.van_positions`) only moves forward in time.
  - The workers create the coming week's partitions and drop those past `PING_RETENTION_DAYS` (30).
- **Van stock is stock moves.** `POST /v1/supply/loads` moves tires between hubs and vans. When a job
  becomes installed, consumer `supply.install_from_van` moves its catalog tires from the van (or the default
  hub) to one "installed on vehicles" location, once per job.
- **The technician's day** (`GET /v1/tech/day`) shows their shift, van and the current plan's stops for them,
  with each stop's tires and checklist progress. Town and map point only: the address comes from `/site`.

## Consequences
- The phone app (step 17) can work fully offline: it records actions with keys and times and replays them.
  The acceptance test replays a whole queue with lost responses, then the entire queue again, then late
  copies under new keys. Every status change, step, photo and point lands exactly once, at the phone's times.
- Photo bytes never touch the API. Storage is reached with presigned URLs, plus one HEAD on completion.
- An upload is one signed PUT of at most 10 MB, not resumable in pieces as the spec suggests: phones resize
  photos, and a failed photo is simply sent again. Revisit if uploads fail often on poor signal (S3
  multipart uploads with signed part URLs fit the same adapter).
- Installing can drive a van's on-hand stock negative when its loading was not recorded. That is visible
  in stock reports rather than blocking the install.

## Revisit when
- Uploads fail often on weak signal (resumable uploads).
- Stage 1 moves latest positions to Redis.
- Partner technicians work network jobs (their access goes through assignments).
