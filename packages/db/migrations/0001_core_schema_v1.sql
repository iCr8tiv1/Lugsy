-- =====================================================================
-- LUGSY schema v1
-- One data model from a solo operator to an enterprise.
-- Rules: every business row carries org_id; each module owns one schema;
-- ids are UUIDv7; money is integer cents + ISO currency; times are UTC.
-- Access: the API sets app.org_id / app.user_id per transaction
-- (SET LOCAL), and row-level security enforces the tenant boundary.
-- Portable Postgres 16 + PostGIS + ltree. On Supabase, run as a migration.
-- =====================================================================

-- Extensions live in their own schema (Supabase convention; keeps public clean).
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists postgis with schema extensions;
create extension if not exists ltree with schema extensions;
set search_path = public, extensions;
do $$ begin
  execute format('alter database %I set search_path = "$user", public, extensions', current_database());
exception when insufficient_privilege then
  raise notice 'search_path is managed by the platform; leaving it as is';
end $$;

create schema if not exists core;
create schema if not exists catalog;
create schema if not exists booking;
create schema if not exists quote;
create schema if not exists jobs;
create schema if not exists dispatch;
create schema if not exists supply;
create schema if not exists money;
create schema if not exists intel;

-- ---------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------

-- Time-ordered UUID (RFC 9562 v7). Postgres 18 has uuidv7(); this keeps 16 working.
create or replace function core.uuid_v7() returns uuid
language plpgsql volatile as $$
declare
  ms bigint := floor(extract(epoch from clock_timestamp()) * 1000);
  b  bytea  := extensions.gen_random_bytes(16);
begin
  b := set_byte(b, 0, ((ms >> 40) & 255)::int);
  b := set_byte(b, 1, ((ms >> 32) & 255)::int);
  b := set_byte(b, 2, ((ms >> 24) & 255)::int);
  b := set_byte(b, 3, ((ms >> 16) & 255)::int);
  b := set_byte(b, 4, ((ms >> 8) & 255)::int);
  b := set_byte(b, 5, (ms & 255)::int);
  b := set_byte(b, 6, (get_byte(b, 6) & 15) | 112);   -- version 7
  b := set_byte(b, 8, (get_byte(b, 8) & 63) | 128);   -- variant 10
  return encode(b, 'hex')::uuid;
end $$;

-- Request context, set by the API inside each transaction.
create or replace function core.current_org_id() returns uuid
language sql stable as $$ select nullif(current_setting('app.org_id', true), '')::uuid $$;

create or replace function core.current_user_id() returns uuid
language sql stable as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- updated_at and optimistic-concurrency version on every mutable table.
create or replace function core.touch_row() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  new.version := old.version + 1;
  return new;
end $$;

-- Attaches the standard columns' trigger and RLS policy to a tenant table.
create or replace function core.apply_tenant_rules(tbl regclass) returns void
language plpgsql as $$
begin
  execute format('create trigger touch_row before update on %s for each row execute function core.touch_row()', tbl);
  execute format('alter table %s enable row level security', tbl);
  execute format('alter table %s force row level security', tbl);
  execute format($p$create policy tenant_isolation on %s
                    using (org_id = core.current_org_id())
                    with check (org_id = core.current_org_id())$p$, tbl);
end $$;

-- ---------------------------------------------------------------------
-- CORE: organizations, people, access, plans, zones, events
-- ---------------------------------------------------------------------

create table core.plans (
  id            uuid primary key default core.uuid_v7(),
  key           text not null unique,              -- solo, fleet, network_partner, enterprise
  name          text not null,
  entitlements  jsonb not null default '{}'::jsonb, -- {"max_vans":3,"sso":false,"api_rpm":600,...}
  created_at    timestamptz not null default now()
);

create table core.cells (
  key           text primary key,                  -- us-east-1, eu-west-1 ...
  region        text not null,
  is_active     boolean not null default true
);

create table core.organizations (
  id            uuid primary key default core.uuid_v7(),
  kind          text not null check (kind in ('platform','solo_operator','fleet_operator','partner_company','enterprise')),
  name          text not null,
  parent_org_id uuid references core.organizations(id),
  plan_id       uuid not null references core.plans(id),
  cell_key      text not null references core.cells(key),
  isolation     text not null default 'pooled' check (isolation in ('pooled','dedicated_cell','dedicated_database')),
  status        text not null default 'active' check (status in ('active','suspended','closed')),
  currency      char(3) not null default 'USD',
  time_zone     text not null default 'America/New_York',
  settings      jsonb not null default '{}'::jsonb, -- branding, booking domain, defaults
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1
);
-- Organizations see only themselves; the platform org manages others through the service role.
alter table core.organizations enable row level security;
alter table core.organizations force row level security;
create policy org_self on core.organizations using (id = core.current_org_id());
create trigger touch_row before update on core.organizations for each row execute function core.touch_row();

create table core.users (
  id            uuid primary key default core.uuid_v7(), -- equals the identity provider's user id
  email         text unique,
  phone         text,
  display_name  text not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1
);

create table core.org_units (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  parent_id     uuid,
  kind          text not null check (kind in ('region','branch','team')),
  name          text not null,
  path          ltree not null,                    -- e.g. org.northeast.boston
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, parent_id) references core.org_units(org_id, id)
);
create index on core.org_units using gist (path);
select core.apply_tenant_rules('core.org_units');

create table core.roles (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid references core.organizations(id), -- null = standard role for every org
  key           text not null,
  name          text not null,
  permissions   text[] not null,                   -- {'jobs.read','jobs.assign','pricing.publish'}
  created_at    timestamptz not null default now(),
  unique nulls not distinct (org_id, key)
);
alter table core.roles enable row level security;
alter table core.roles force row level security;
create policy roles_visible on core.roles using (org_id is null or org_id = core.current_org_id())
  with check (org_id = core.current_org_id());

create table core.memberships (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  user_id       uuid not null references core.users(id),
  unit_id       uuid,                              -- null = whole organization
  role_keys     text[] not null,
  status        text not null default 'active' check (status in ('invited','active','suspended','removed')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, user_id),
  foreign key (org_id, unit_id) references core.org_units(org_id, id)
);
select core.apply_tenant_rules('core.memberships');

create table core.org_relationships (
  id              uuid primary key default core.uuid_v7(),
  org_id          uuid not null references core.organizations(id),  -- e.g. the platform or a fleet operator
  related_org_id  uuid not null references core.organizations(id),  -- e.g. a partner company or customer account
  kind            text not null check (kind in ('network_partner','customer_account','reseller','subsidiary')),
  terms           jsonb not null default '{}'::jsonb,                 -- revenue share, payout schedule
  status          text not null default 'active' check (status in ('pending','active','ended')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  version         integer not null default 1,
  unique (org_id, related_org_id, kind)
);
select core.apply_tenant_rules('core.org_relationships');

create table core.zones (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  name          text not null,
  area          geography(MultiPolygon, 4326) not null,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id)
);
create index on core.zones using gist (area);
select core.apply_tenant_rules('core.zones');

-- Append-only event log, partitioned by month. The audit trail, the analytics
-- source, and the feed for webhooks and future services.
create table core.event_log (
  id              uuid not null default core.uuid_v7(),
  org_id          uuid not null,
  aggregate_type  text not null,                   -- job, quote, payment ...
  aggregate_id    uuid not null,
  event_type      text not null,                   -- job.status_changed
  event_version   integer not null default 1,
  payload         jsonb not null,
  actor_user_id   uuid,
  actor_kind      text not null default 'user' check (actor_kind in ('user','system','ai','integration')),
  correlation_id  uuid,
  occurred_at     timestamptz not null default now(),
  primary key (occurred_at, id)
) partition by range (occurred_at);
create table core.event_log_default partition of core.event_log default;
create index on core.event_log (org_id, aggregate_type, aggregate_id, occurred_at);
alter table core.event_log enable row level security;
alter table core.event_log force row level security;
create policy tenant_read on core.event_log for select using (org_id = core.current_org_id());
create policy tenant_insert on core.event_log for insert with check (org_id = core.current_org_id());

create or replace function core.block_change() returns trigger
language plpgsql as $$
begin
  raise exception 'core.event_log is append-only';
end $$;
create trigger append_only before update or delete on core.event_log
  for each row execute function core.block_change();

-- Transactional outbox: written in the same transaction as the event,
-- removed by the relay once published to the queue or stream.
create table core.outbox (
  event_id      uuid primary key,
  occurred_at   timestamptz not null,
  topic         text not null,
  attempts      integer not null default 0,
  next_try_at   timestamptz not null default now()
);
create index on core.outbox (next_try_at);
alter table core.outbox enable row level security;   -- no policies: only the relay's service role reads it

create or replace function core.emit(
  p_aggregate_type text, p_aggregate_id uuid, p_event_type text, p_payload jsonb,
  p_actor_kind text default 'user', p_event_version int default 1
) returns uuid
language plpgsql security definer set search_path = core, public as $$
declare
  v_id uuid := core.uuid_v7();
  v_at timestamptz := now();
begin
  if core.current_org_id() is null then
    raise exception 'app.org_id is not set';
  end if;
  insert into core.event_log (id, org_id, aggregate_type, aggregate_id, event_type, event_version,
                              payload, actor_user_id, actor_kind, occurred_at)
  values (v_id, core.current_org_id(), p_aggregate_type, p_aggregate_id, p_event_type, p_event_version,
          p_payload, core.current_user_id(), p_actor_kind, v_at);
  insert into core.outbox (event_id, occurred_at, topic) values (v_id, v_at, p_event_type);
  return v_id;
end $$;

-- Idempotency: the API stores each mutating request's key and response.
create table core.idempotency_keys (
  org_id        uuid not null,
  key           text not null,
  request_hash  text not null,
  response      jsonb,
  created_at    timestamptz not null default now(),
  primary key (org_id, key)
);
alter table core.idempotency_keys enable row level security;
alter table core.idempotency_keys force row level security;
create policy tenant_isolation on core.idempotency_keys
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());

-- ---------------------------------------------------------------------
-- CATALOG: shared tire data (global reference) + per-org services and rules
-- ---------------------------------------------------------------------

-- Global, read-only reference data: the one deliberate exception to org_id.
create table catalog.tire_products (
  id            uuid primary key default core.uuid_v7(),
  brand         text not null,
  model         text not null,
  size          text not null,                     -- 225/65R17
  width_mm      integer, aspect integer, rim_in numeric(4,1),
  load_index    integer, speed_rating text,
  season        text check (season in ('all_season','all_weather','summer','winter','all_terrain')),
  is_run_flat   boolean not null default false,
  identifiers   jsonb not null default '{}'::jsonb, -- UPC, MPN, distributor codes
  created_at    timestamptz not null default now()
);
create index on catalog.tire_products (size);

create table catalog.services (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  code          text not null,                     -- tire_install, tpms_relearn ...
  name          text not null,
  requires      text[] not null default '{}',      -- van capabilities needed
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, code),
  unique (org_id, id)
);
select core.apply_tenant_rules('catalog.services');

-- Service Studio: versioned pricing and labor rules. Published versions are frozen.
create table catalog.rule_versions (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  number        integer not null,
  status        text not null default 'draft' check (status in ('draft','published','retired')),
  rules         jsonb not null,                    -- validated against the contracts package schema
  published_at  timestamptz,
  published_by  uuid references core.users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, number),
  unique (org_id, id)
);
create unique index one_published_rule_set on catalog.rule_versions (org_id) where status = 'published';
select core.apply_tenant_rules('catalog.rule_versions');

create or replace function catalog.freeze_published() returns trigger
language plpgsql as $$
begin
  if old.status = 'published' and (new.rules is distinct from old.rules) then
    raise exception 'published rule versions are frozen; create a new version';
  end if;
  return new;
end $$;
create trigger freeze_published before update on catalog.rule_versions
  for each row execute function catalog.freeze_published();

-- ---------------------------------------------------------------------
-- BOOKING: customers, vehicles, locations
-- ---------------------------------------------------------------------

create table booking.customers (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  user_id       uuid references core.users(id),    -- set when the customer has an app login
  name          text not null,
  email         text,
  phone         text,
  marketing_ok  boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id)
);
select core.apply_tenant_rules('booking.customers');

create table booking.vehicles (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null,
  customer_id      uuid not null,
  year             integer, make text, model text, trim text,
  vin              text, plate text, plate_region text,
  fitment_provider text,
  fitment_id       text,                           -- the provider's id, so quotes and techs share one spec
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, customer_id) references booking.customers(org_id, id)
);
select core.apply_tenant_rules('booking.vehicles');

create table booking.locations (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  customer_id   uuid,
  label         text,
  address       jsonb not null,                    -- line1, city, region, postal, country
  point         geography(Point, 4326) not null,
  h3_r9         text,                              -- H3 cell for demand and dispatch grids
  site_notes    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, customer_id) references booking.customers(org_id, id)
);
create index on booking.locations using gist (point);
select core.apply_tenant_rules('booking.locations');

-- ---------------------------------------------------------------------
-- QUOTE
-- ---------------------------------------------------------------------

create table quote.quotes (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null,
  customer_id      uuid,
  vehicle_id       uuid,
  rule_version_id  uuid not null,
  status           text not null default 'open' check (status in ('open','accepted','expired','void')),
  subtotal_cents   bigint not null check (subtotal_cents >= 0),
  tax_cents        bigint not null default 0 check (tax_cents >= 0),
  total_cents      bigint not null check (total_cents >= 0),
  currency         char(3) not null,
  expires_at       timestamptz not null,
  engine_version   text not null,                  -- quote engine build that priced it
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, customer_id) references booking.customers(org_id, id),
  foreign key (org_id, vehicle_id) references booking.vehicles(org_id, id),
  foreign key (org_id, rule_version_id) references catalog.rule_versions(org_id, id)
);
select core.apply_tenant_rules('quote.quotes');

create table quote.quote_lines (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null,
  quote_id         uuid not null,
  kind             text not null check (kind in ('tire','service','fee','discount','tax')),
  tire_product_id  uuid references catalog.tire_products(id),
  service_code     text,
  description      text not null,
  quantity         numeric(10,2) not null,
  unit_cents       bigint not null,
  total_cents      bigint not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  foreign key (org_id, quote_id) references quote.quotes(org_id, id) on delete cascade
);
select core.apply_tenant_rules('quote.quote_lines');

-- ---------------------------------------------------------------------
-- JOBS: the job record, its state machine, cross-org assignments
-- ---------------------------------------------------------------------

create table jobs.statuses (
  code          text primary key,
  sort_order    integer not null,
  is_terminal   boolean not null default false
);
insert into jobs.statuses (code, sort_order, is_terminal) values
  ('draft',1,false),('booked',2,false),('tires_ordered',3,false),('tires_received',4,false),
  ('assigned',5,false),('en_route',6,false),('on_site',7,false),('installed',8,false),
  ('paid',9,false),('closed',10,true),('on_hold',11,false),('rescheduled',12,false),
  ('cancelled',13,true),('failed',14,true);

create table jobs.transitions (
  from_status   text not null references jobs.statuses(code),
  to_status     text not null references jobs.statuses(code),
  permission    text not null,                     -- permission the actor needs
  primary key (from_status, to_status)
);
insert into jobs.transitions (from_status, to_status, permission) values
  ('draft','booked','jobs.book'),
  ('booked','tires_ordered','supply.order'),
  ('booked','assigned','jobs.assign'),               -- tires already on a van
  ('tires_ordered','tires_received','supply.receive'),
  ('tires_received','assigned','jobs.assign'),
  ('assigned','en_route','jobs.work'),
  ('en_route','on_site','jobs.work'),
  ('on_site','installed','jobs.work'),
  ('installed','paid','money.capture'),
  ('paid','closed','jobs.close'),
  ('booked','on_hold','jobs.manage'), ('tires_ordered','on_hold','jobs.manage'),
  ('tires_received','on_hold','jobs.manage'), ('assigned','on_hold','jobs.manage'),
  ('en_route','on_hold','jobs.manage'), ('on_site','on_hold','jobs.manage'),
  ('on_hold','rescheduled','jobs.manage'),
  ('rescheduled','booked','jobs.manage'),
  ('draft','cancelled','jobs.manage'), ('booked','cancelled','jobs.manage'),
  ('tires_ordered','cancelled','jobs.manage'), ('tires_received','cancelled','jobs.manage'),
  ('assigned','cancelled','jobs.manage'), ('on_hold','cancelled','jobs.manage'),
  ('on_site','failed','jobs.manage'), ('on_hold','failed','jobs.manage');

create table jobs.jobs (
  id                uuid primary key default core.uuid_v7(),
  org_id            uuid not null,                 -- owner: seller of record
  performer_org_id  uuid not null references core.organizations(id),
  unit_id           uuid,
  customer_id       uuid not null,
  vehicle_id        uuid not null,
  location_id       uuid not null,
  quote_id          uuid,
  rule_version_id   uuid not null,
  status            text not null default 'draft' references jobs.statuses(code),
  window_start      timestamptz not null,
  window_end        timestamptz not null check (window_end > window_start),
  assigned_van_id   uuid,
  assigned_user_id  uuid references core.users(id),
  total_cents       bigint not null default 0,
  currency          char(3) not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  version           integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, customer_id) references booking.customers(org_id, id),
  foreign key (org_id, vehicle_id) references booking.vehicles(org_id, id),
  foreign key (org_id, location_id) references booking.locations(org_id, id),
  foreign key (org_id, quote_id) references quote.quotes(org_id, id),
  foreign key (org_id, rule_version_id) references catalog.rule_versions(org_id, id),
  foreign key (org_id, unit_id) references core.org_units(org_id, id)
);
create index on jobs.jobs (org_id, status, window_start);
create index on jobs.jobs (performer_org_id, status, window_start);

-- A network job opens to the performer only through an active assignment.
create table jobs.assignments (
  id                 uuid primary key default core.uuid_v7(),
  org_id             uuid not null,                -- owner org
  job_id             uuid not null,
  performer_org_id   uuid not null references core.organizations(id),
  performer_user_id  uuid references core.users(id),
  status             text not null default 'active' check (status in ('offered','active','ended','revoked')),
  starts_at          timestamptz not null default now(),
  ends_at            timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  version            integer not null default 1,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
create index on jobs.assignments (performer_org_id, status);
alter table jobs.assignments enable row level security;
alter table jobs.assignments force row level security;
create policy owner_all on jobs.assignments
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());
create policy performer_read on jobs.assignments for select
  using (performer_org_id = core.current_org_id());
create trigger touch_row before update on jobs.assignments for each row execute function core.touch_row();

create or replace function jobs.performer_can_see(p_job_id uuid) returns boolean
language sql stable security definer set search_path = jobs, core as $$
  select exists (
    select 1 from jobs.assignments a
    where a.job_id = p_job_id
      and a.performer_org_id = core.current_org_id()
      and a.status = 'active'
      and a.starts_at <= now()
      and (a.ends_at is null or a.ends_at > now())
  )
$$;

alter table jobs.jobs enable row level security;
alter table jobs.jobs force row level security;
create policy owner_all on jobs.jobs
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());
create policy performer_read on jobs.jobs for select
  using (performer_org_id = core.current_org_id() and jobs.performer_can_see(id));
create trigger touch_row before update on jobs.jobs for each row execute function core.touch_row();

-- The only way to change a job's status: checks the transition, bumps the
-- version (optimistic concurrency) and writes the event in one transaction.
create or replace function jobs.transition(p_job_id uuid, p_to text, p_expected_version int, p_reason jsonb default '{}'::jsonb)
returns jobs.jobs
language plpgsql as $$
declare
  j jobs.jobs;
begin
  select * into j from jobs.jobs where id = p_job_id for update;
  if not found then raise exception 'job % not found', p_job_id; end if;
  if j.version <> p_expected_version then
    raise exception 'version conflict: job % is at %, not %', p_job_id, j.version, p_expected_version
      using errcode = '40001';
  end if;
  if not exists (select 1 from jobs.transitions t where t.from_status = j.status and t.to_status = p_to) then
    raise exception 'transition % -> % is not allowed', j.status, p_to;
  end if;
  perform set_config('jobs.in_transition', 'on', true);
  update jobs.jobs set status = p_to where id = p_job_id returning * into j;
  perform set_config('jobs.in_transition', 'off', true);
  perform core.emit('job', p_job_id, 'job.status_changed',
    jsonb_build_object('to', p_to, 'version', j.version, 'reason', p_reason));
  return j;
end $$;

-- Guard: status may only change through jobs.transition, so every change has its event.
create or replace function jobs.guard_status() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status
     and coalesce(current_setting('jobs.in_transition', true), '') <> 'on' then
    raise exception 'change job status with jobs.transition()';
  end if;
  return new;
end $$;
create trigger guard_status before update of status on jobs.jobs
  for each row execute function jobs.guard_status();

-- A performer may read the customer, vehicle and location of a job assigned to them.
create or replace function jobs.performer_can_see_ref(p_kind text, p_ref uuid) returns boolean
language sql stable security definer set search_path = jobs, core as $$
  select exists (
    select 1 from jobs.jobs j
    join jobs.assignments a on a.job_id = j.id
    where a.performer_org_id = core.current_org_id()
      and a.status = 'active' and a.starts_at <= now() and (a.ends_at is null or a.ends_at > now())
      and case p_kind when 'customer' then j.customer_id = p_ref
                      when 'vehicle'  then j.vehicle_id  = p_ref
                      when 'location' then j.location_id = p_ref
                      else false end
  )
$$;
create policy performer_read on booking.customers for select using (jobs.performer_can_see_ref('customer', id));
create policy performer_read on booking.vehicles  for select using (jobs.performer_can_see_ref('vehicle', id));
create policy performer_read on booking.locations for select using (jobs.performer_can_see_ref('location', id));

create table jobs.job_lines (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null,
  job_id           uuid not null,
  kind             text not null check (kind in ('tire','service','fee','discount','tax')),
  tire_product_id  uuid references catalog.tire_products(id),
  service_code     text,
  quantity         numeric(10,2) not null,
  unit_cents       bigint not null,
  total_cents      bigint not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id) on delete cascade
);
select core.apply_tenant_rules('jobs.job_lines');

create table jobs.job_media (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  job_id        uuid not null,
  kind          text not null check (kind in ('before','after','torque','damage','signature','tire_label','other')),
  storage_path  text not null,                     -- object storage key, never a public URL
  taken_at      timestamptz not null,
  taken_by      uuid references core.users(id),
  point         geography(Point, 4326),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
select core.apply_tenant_rules('jobs.job_media');

create table jobs.exceptions (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  job_id        uuid not null,
  code          text not null check (code in ('wrong_tire','no_fit','lock_key_missing','customer_absent',
                                              'unsafe_site','weather','wheel_damage','van_breakdown','running_late','other')),
  status        text not null default 'open' check (status in ('open','resolved','dismissed')),
  details       jsonb not null default '{}'::jsonb,
  opened_by     uuid references core.users(id),
  resolved_by   uuid references core.users(id),
  resolved_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
create index on jobs.exceptions (org_id, status);
select core.apply_tenant_rules('jobs.exceptions');

-- ---------------------------------------------------------------------
-- DISPATCH: vans, shifts, location pings, routes, offers
-- ---------------------------------------------------------------------

create table dispatch.vans (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  unit_id       uuid,
  name          text not null,
  capabilities  jsonb not null default '{}'::jsonb, -- {"max_rim_in":22,"run_flat":true,"tpms_tool":true}
  home_point    geography(Point, 4326),
  status        text not null default 'active' check (status in ('active','maintenance','retired')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, unit_id) references core.org_units(org_id, id)
);
select core.apply_tenant_rules('dispatch.vans');

alter table jobs.jobs add foreign key (org_id, assigned_van_id) references dispatch.vans(org_id, id);

create table dispatch.shifts (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  user_id       uuid not null references core.users(id),
  van_id        uuid,
  planned_start timestamptz not null,
  planned_end   timestamptz not null,
  clock_in_at   timestamptz,
  clock_out_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  foreign key (org_id, van_id) references dispatch.vans(org_id, id)
);
select core.apply_tenant_rules('dispatch.shifts');

-- High-volume GPS trail, partitioned by day; old partitions are dropped on a retention schedule.
create table dispatch.van_pings (
  org_id        uuid not null,
  van_id        uuid not null,
  at            timestamptz not null,
  point         geography(Point, 4326) not null,
  h3_r9         text,                              -- H3 cell, same grid as booking.locations
  speed_mps     real,
  heading_deg   real,
  primary key (van_id, at)
) partition by range (at);
create table dispatch.van_pings_default partition of dispatch.van_pings default;
alter table dispatch.van_pings enable row level security;
alter table dispatch.van_pings force row level security;
create policy tenant_isolation on dispatch.van_pings
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());

create table dispatch.routes (
  id             uuid primary key default core.uuid_v7(),
  org_id         uuid not null,
  van_id         uuid not null,
  service_date   date not null,
  plan_version   integer not null default 1,
  status         text not null default 'planned' check (status in ('planned','active','done')),
  engine_version text not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  version        integer not null default 1,
  unique (org_id, id),
  unique (van_id, service_date, plan_version),
  foreign key (org_id, van_id) references dispatch.vans(org_id, id)
);
select core.apply_tenant_rules('dispatch.routes');

create table dispatch.route_stops (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  route_id      uuid not null,
  job_id        uuid not null,
  sequence      integer not null,
  planned_eta   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (route_id, sequence),
  foreign key (org_id, route_id) references dispatch.routes(org_id, id) on delete cascade,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
select core.apply_tenant_rules('dispatch.route_stops');

create table dispatch.offers (
  id                 uuid primary key default core.uuid_v7(),
  org_id             uuid not null,                -- owner org making the offer
  job_id             uuid not null,
  offered_org_id     uuid not null references core.organizations(id),
  offered_user_id    uuid references core.users(id),
  status             text not null default 'open' check (status in ('open','accepted','declined','expired','withdrawn')),
  expires_at         timestamptz not null,
  responded_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  version            integer not null default 1,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
create index on dispatch.offers (offered_org_id, status, expires_at);
alter table dispatch.offers enable row level security;
alter table dispatch.offers force row level security;
create policy owner_all on dispatch.offers
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());
create policy offeree_read on dispatch.offers for select using (offered_org_id = core.current_org_id());
create trigger touch_row before update on dispatch.offers for each row execute function core.touch_row();

-- ---------------------------------------------------------------------
-- SUPPLY: distributor accounts, purchasing, stock, disposal
-- ---------------------------------------------------------------------

create table supply.distributor_accounts (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null references core.organizations(id),
  distributor_key  text not null,                  -- adapter key, e.g. 'atd', 'tirehub', 'aggregator_x'
  account_ref      text not null,                  -- dealer number
  secret_ref       text not null,                  -- pointer to the secrets manager, never the secret
  is_active        boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  unique (org_id, distributor_key, account_ref),
  unique (org_id, id)
);
select core.apply_tenant_rules('supply.distributor_accounts');

create table supply.stock_locations (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  kind          text not null check (kind in ('hub','van','in_transit','supplier','disposal')),
  name          text not null,
  van_id        uuid,
  point         geography(Point, 4326),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, van_id) references dispatch.vans(org_id, id)
);
select core.apply_tenant_rules('supply.stock_locations');

create table supply.supplier_orders (
  id                      uuid primary key default core.uuid_v7(),
  org_id                  uuid not null,
  distributor_account_id  uuid not null,
  external_ref            text,
  status                  text not null default 'draft' check (status in ('draft','placed','confirmed','shipped','received','cancelled','returned')),
  deliver_to_location_id  uuid not null,
  promised_at             timestamptz,
  total_cents             bigint not null default 0,
  currency                char(3) not null,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  version                 integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, distributor_account_id) references supply.distributor_accounts(org_id, id),
  foreign key (org_id, deliver_to_location_id) references supply.stock_locations(org_id, id)
);
select core.apply_tenant_rules('supply.supplier_orders');

create table supply.supplier_order_lines (
  id                 uuid primary key default core.uuid_v7(),
  org_id             uuid not null,
  supplier_order_id  uuid not null,
  tire_product_id    uuid not null references catalog.tire_products(id),
  job_id             uuid,                         -- tagged to a job when bought for one
  quantity           integer not null check (quantity > 0),
  unit_cost_cents    bigint not null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  version            integer not null default 1,
  foreign key (org_id, supplier_order_id) references supply.supplier_orders(org_id, id) on delete cascade,
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
select core.apply_tenant_rules('supply.supplier_order_lines');

-- Every unit of stock that moves is a row: received, loaded, installed, returned, disposed.
create table supply.stock_moves (
  id                 uuid primary key default core.uuid_v7(),
  org_id             uuid not null,
  tire_product_id    uuid references catalog.tire_products(id), -- null for old casings
  quantity           integer not null check (quantity > 0),
  from_location_id   uuid not null,
  to_location_id     uuid not null,
  job_id             uuid,
  reason             text not null check (reason in ('receive','load','unload','install','return','swap','dispose','adjust')),
  scanned_by         uuid references core.users(id),
  moved_at           timestamptz not null default now(),
  foreign key (org_id, from_location_id) references supply.stock_locations(org_id, id),
  foreign key (org_id, to_location_id) references supply.stock_locations(org_id, id),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
create index on supply.stock_moves (org_id, tire_product_id, moved_at);
alter table supply.stock_moves enable row level security;
alter table supply.stock_moves force row level security;
create policy tenant_isolation on supply.stock_moves
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());
create trigger append_only before update or delete on supply.stock_moves
  for each row execute function core.block_change();

-- On-hand stock is derived, never typed.
create view supply.on_hand with (security_invoker = true) as
  select org_id, location_id, tire_product_id, sum(qty)::integer as quantity
  from (
    select org_id, to_location_id as location_id, tire_product_id, quantity as qty from supply.stock_moves
    union all
    select org_id, from_location_id, tire_product_id, -quantity from supply.stock_moves
  ) m
  group by org_id, location_id, tire_product_id;

-- ---------------------------------------------------------------------
-- MONEY: payments, double-entry ledger, payouts
-- ---------------------------------------------------------------------

create table money.payments (
  id             uuid primary key default core.uuid_v7(),
  org_id         uuid not null,
  job_id         uuid not null,
  provider       text not null,                    -- adapter key, e.g. 'stripe'
  provider_ref   text not null,
  status         text not null check (status in ('authorized','captured','refunded','partially_refunded','failed','voided')),
  amount_cents   bigint not null check (amount_cents >= 0),
  currency       char(3) not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  version        integer not null default 1,
  unique (provider, provider_ref),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
select core.apply_tenant_rules('money.payments');

create table money.ledger_entries (
  id             uuid primary key default core.uuid_v7(),
  org_id         uuid not null,
  txn_id         uuid not null,                    -- groups the balanced lines of one transaction
  account        text not null,                    -- cash, revenue.tires, revenue.service, cogs.tires, payable.partner, fees.card ...
  debit_cents    bigint not null default 0 check (debit_cents >= 0),
  credit_cents   bigint not null default 0 check (credit_cents >= 0),
  currency       char(3) not null,
  job_id         uuid,
  counterparty_org_id uuid references core.organizations(id),
  memo           text,
  posted_at      timestamptz not null default now(),
  check ((debit_cents = 0) <> (credit_cents = 0)),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
create index on money.ledger_entries (org_id, txn_id);
create index on money.ledger_entries (org_id, account, posted_at);
alter table money.ledger_entries enable row level security;
alter table money.ledger_entries force row level security;
create policy tenant_isolation on money.ledger_entries
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());
create trigger append_only before update or delete on money.ledger_entries
  for each row execute function core.block_change();

-- Every transaction must balance, checked at commit.
create or replace function money.check_balanced() returns trigger
language plpgsql as $$
declare
  d bigint; c bigint;
begin
  select coalesce(sum(debit_cents),0), coalesce(sum(credit_cents),0) into d, c
  from money.ledger_entries where txn_id = new.txn_id;
  if d <> c then
    raise exception 'ledger transaction % does not balance (debits %, credits %)', new.txn_id, d, c;
  end if;
  return null;
end $$;
create constraint trigger balanced after insert on money.ledger_entries
  deferrable initially deferred for each row execute function money.check_balanced();

create table money.payouts (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null,                  -- paying org (owner / platform)
  payee_org_id     uuid not null references core.organizations(id),
  payee_user_id    uuid references core.users(id),
  provider         text not null,
  provider_ref     text,
  status           text not null default 'pending' check (status in ('pending','in_transit','paid','failed')),
  amount_cents     bigint not null check (amount_cents > 0),
  currency         char(3) not null,
  period_start     date not null,
  period_end       date not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1
);
alter table money.payouts enable row level security;
alter table money.payouts force row level security;
create policy payer_all on money.payouts
  using (org_id = core.current_org_id()) with check (org_id = core.current_org_id());
create policy payee_read on money.payouts for select using (payee_org_id = core.current_org_id());
create trigger touch_row before update on money.payouts for each row execute function core.touch_row();

-- ---------------------------------------------------------------------
-- INTEL: every AI suggestion, its inputs, and the human decision
-- ---------------------------------------------------------------------

create table intel.suggestions (
  id             uuid primary key default core.uuid_v7(),
  org_id         uuid not null references core.organizations(id),
  kind           text not null,                    -- dispatch_fix, sidewall_read, eta, demand_price ...
  subject_type   text not null,
  subject_id     uuid not null,
  input          jsonb not null,
  output         jsonb not null,
  model          text not null,
  model_version  text not null,
  confidence     real,
  status         text not null default 'proposed' check (status in ('proposed','accepted','edited','rejected','expired','auto_applied')),
  decided_by     uuid references core.users(id),
  decided_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  version        integer not null default 1
);
create index on intel.suggestions (org_id, kind, created_at);
select core.apply_tenant_rules('intel.suggestions');

-- ---------------------------------------------------------------------
-- Application role used by the API. Never a superuser; RLS always applies.
-- ---------------------------------------------------------------------
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'lugsy_app') then
    create role lugsy_app nologin;
  end if;
end $$;
alter role lugsy_app set search_path = "$user", public, extensions;
do $$ begin
  grant usage on schema extensions to lugsy_app;
exception when insufficient_privilege then
  raise notice 'extensions schema usage is granted by the platform';
end $$;
grant usage on schema core, catalog, booking, quote, jobs, dispatch, supply, money, intel to lugsy_app;
grant select, insert, update, delete on all tables in schema catalog, booking, quote, jobs, dispatch, supply, intel to lugsy_app;
grant select, insert, update, delete on core.org_units, core.memberships, core.org_relationships, core.zones, core.idempotency_keys to lugsy_app;
grant select on core.organizations, core.roles, core.plans, core.cells, core.users to lugsy_app;
grant select, insert on core.event_log, money.ledger_entries, supply.stock_moves to lugsy_app;
grant select, insert, update on money.payments, money.payouts to lugsy_app;
revoke update, delete on core.event_log, money.ledger_entries, supply.stock_moves from lugsy_app;
revoke insert, update, delete on catalog.tire_products from lugsy_app;
grant execute on all functions in schema core, jobs to lugsy_app;
