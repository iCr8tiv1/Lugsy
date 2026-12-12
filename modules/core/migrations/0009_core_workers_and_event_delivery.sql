-- Background workers: delivering events from the outbox, and retention.

-- 1. Roles. lugsy_system holds the worker's cross-company privileges, kept as narrow as possible:
--    the outbox, the event log (whose payloads carry no personal data, ADR 0014), delivery records,
--    and idempotency keys that have already expired. It cannot read any business table.
--    lugsy_workers is the login: no privileges of its own; each transaction picks lugsy_system, or
--    lugsy_app with an organization set when a consumer works on that company's data.
--    No password is set here (docs/runbooks/database-login.md).
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'lugsy_system') then
    create role lugsy_system nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'lugsy_workers') then
    create role lugsy_workers login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 10;
  end if;
end $$;
grant lugsy_system to lugsy_workers with inherit false, set true;
grant lugsy_app to lugsy_workers with inherit false, set true;
alter role lugsy_workers set search_path = "$user", public, extensions;
alter role lugsy_workers set statement_timeout = '60s';
alter role lugsy_workers set lock_timeout = '5s';
alter role lugsy_workers set idle_in_transaction_session_timeout = '60s';
grant usage on schema core to lugsy_system;

-- 2. Outbox: the worker claims, reschedules and removes rows.
alter table core.outbox add column last_error text;
grant select, update, delete on core.outbox to lugsy_system;
create policy worker_all on core.outbox for all to lugsy_system using (true) with check (true);

-- 3. Event log: the worker reads events across companies to deliver them. Still append-only.
grant select on core.event_log to lugsy_system;
create policy worker_read on core.event_log for select to lugsy_system using (true);

-- 4. Which consumer has handled which event. Written in the same transaction as the consumer's own
--    work, so a retry never repeats work that already committed.
create table core.event_deliveries (
  event_id     uuid not null,
  consumer     text not null,
  delivered_at timestamptz not null default now(),
  primary key (event_id, consumer)
);
create index on core.event_deliveries (delivered_at);
alter table core.event_deliveries enable row level security;
alter table core.event_deliveries force row level security;
create policy worker_all on core.event_deliveries for all to lugsy_system using (true) with check (true);
grant select, insert, delete on core.event_deliveries to lugsy_system;

-- 5. Events that kept failing after every retry, kept for a person to look at and replay.
create table core.outbox_dead (
  event_id     uuid primary key,
  occurred_at  timestamptz not null,
  topic        text not null,
  attempts     integer not null,
  failed       text[] not null,          -- consumers that had not succeeded
  last_error   text,
  died_at      timestamptz not null default now()
);
alter table core.outbox_dead enable row level security;
alter table core.outbox_dead force row level security;
create policy worker_all on core.outbox_dead for all to lugsy_system using (true) with check (true);
grant select, insert on core.outbox_dead to lugsy_system;

-- 6. Retention: the worker can see and delete idempotency keys only once they are a day old,
--    so it never reads a stored response that a retry could still need.
grant select, delete on core.idempotency_keys to lugsy_system;
create policy worker_expired on core.idempotency_keys for all to lugsy_system
  using (created_at < now() - interval '24 hours');
