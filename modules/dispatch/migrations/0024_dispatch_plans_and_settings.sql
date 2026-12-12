-- Route plans: each build of a day's routes is a numbered plan; the newest is current. Routes belong
-- to a plan and a shift (a van is optional: a solo operator may use their own vehicle).

-- 1. Planning settings per organization: travel speeds, time on site, when to plan, whether to assign.
create table dispatch.settings (
  org_id      uuid primary key references core.organizations(id),
  settings    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  version     integer not null default 1
);
select core.apply_tenant_rules('dispatch.settings');
grant select, insert, update on dispatch.settings to lugsy_app;

-- 2. Plans.
alter table dispatch.shifts add constraint shifts_org_id_id_key unique (org_id, id);

create table dispatch.plans (
  id              uuid primary key default core.uuid_v7(),
  org_id          uuid not null references core.organizations(id),
  service_date    date not null,
  number          integer not null check (number > 0),
  status          text not null default 'current' check (status in ('current', 'superseded')),
  engine_version  text not null,
  trigger         text not null check (trigger in ('manual', 'scheduled')),
  built_by        uuid references core.users(id),
  unplaced        jsonb not null default '[]'::jsonb,
  assigned_count  integer not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  version         integer not null default 1,
  unique (org_id, id),
  unique (org_id, service_date, number)
);
create unique index plans_one_current on dispatch.plans (org_id, service_date) where status = 'current';
create index plans_built_by_idx on dispatch.plans (built_by) where built_by is not null;
select core.apply_tenant_rules('dispatch.plans');
grant select, insert, update on dispatch.plans to lugsy_app;

-- 3. Routes belong to a plan and a shift; stops know when they finish and whether they are late.
alter table dispatch.routes
  drop constraint routes_van_id_service_date_plan_version_key,
  alter column van_id drop not null,
  add column plan_id uuid,
  add column shift_id uuid,
  add column user_id uuid references core.users(id),
  add column drive_minutes integer not null default 0,
  add constraint routes_plan_fk foreign key (org_id, plan_id) references dispatch.plans(org_id, id),
  add constraint routes_shift_fk foreign key (org_id, shift_id) references dispatch.shifts(org_id, id),
  add constraint routes_one_per_shift_per_plan unique (plan_id, shift_id);
create index routes_plan_idx on dispatch.routes (org_id, plan_id);
create index routes_van_idx on dispatch.routes (org_id, van_id) where van_id is not null;
create index routes_shift_idx on dispatch.routes (org_id, shift_id);
create index routes_user_idx on dispatch.routes (user_id) where user_id is not null;
alter table dispatch.route_stops
  add column depart_at timestamptz,
  add column late boolean not null default false;
create index route_stops_job_idx on dispatch.route_stops (org_id, job_id);
create index route_stops_route_idx on dispatch.route_stops (org_id, route_id);
grant select, insert, update, delete on dispatch.routes, dispatch.route_stops to lugsy_app;

-- 4. Scheduled planning: the workers may see which organizations have shifts in the next two days,
--    and nothing else about them; each organization's plan is built inside that organization.
grant usage on schema dispatch to lugsy_system;
grant select (org_id, planned_start, cancelled_at) on dispatch.shifts to lugsy_system;
create policy worker_upcoming on dispatch.shifts for select to lugsy_system
  using (cancelled_at is null and planned_start between now() and now() + interval '2 days');
