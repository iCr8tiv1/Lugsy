# 0016. Outbox relay with in-process consumers at stage 0

- Status: accepted
- Date: 2026-12-11

## Context
Every state change writes an event and an outbox row in the same transaction (ADR 0005). Something
must deliver those events to the code that reacts to them (notifications, webhooks, projections), with
retries, without losing or doubling work. No consumer exists yet, and no broker is justified at stage 0
(rule 10).

## Decision
- **The workers app relays the outbox.** It claims due rows with `for update skip locked` and a lease,
  so any number of worker processes can run, and an event whose worker crashed comes back after
  the lease.
- **Consumers run in the worker process**, registered in `apps/workers/src/consumers.ts`. Each one
  declares the event types it handles.
- **Exactly-once database effects.** The delivery record (`core.event_deliveries`) is written first,
  as `lugsy_system`, and acts as the lock; then the consumer's work runs as `lugsy_app` inside the
  event's organization, in the same transaction. Either both commit or neither does. A second worker
  holding the same event (its lease ran out while the first was still busy) waits on the record, then
  skips. A test forces that overlap and fails if the work runs twice. Effects outside the database
  must be idempotent on the event id.
- **Retries and dead letters.** Failures back off from 10 s, doubling to a 1 h cap, with jitter. After
  12 attempts the event moves to `core.outbox_dead`, naming the consumers that failed.
- **Ordering** is roughly by time, not guaranteed per record. Consumers use ids and versions.
- **Least privilege.** The worker logs in as `lugsy_workers`. Its `lugsy_system` role can read the
  outbox and the event log, whose payloads hold no personal data (ADR 0014); it can see and delete
  idempotency keys only once they are 24 hours old; and it cannot read any business table. Delivery
  records and dead letters are system tables without `org_id`, the same exception as the outbox.
- **Monitoring.** Gauges for events waiting, the oldest one's age, dead letters, and time since the
  relay's last pass, checked every 30 s; a log warning when the oldest event is over 5 minutes old or
  new dead letters appear. A per-consumer time limit arrives with the first consumer that calls an
  outside service; database work is already capped by the 60 s statement timeout.
- **Retention**, every 15 minutes: idempotency keys older than 24 hours, and delivery records older
  than 7 days.

## Consequences
No new infrastructure. Event delivery is as durable as Postgres. Throughput is bounded by one
database: comfortably thousands of events a minute, which covers stages 0 and 1.

## Revisit when
- Sustained outbox lag above one minute, or consumers in another language or service: publish from
  the relay to a managed queue or stream behind a queue adapter; consumers keep the same interface.
- Event log size makes the single default partition slow: create monthly partitions and move old
  rows out of the default (a planned operations task).
