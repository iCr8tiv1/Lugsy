-- GPS from the technician's phone: the full trail in daily partitions of dispatch.van_pings, and the
-- latest position per van for live views. Points are accepted only while the technician is clocked in.

-- 1. How accurate the phone said each point was, in metres.
alter table dispatch.van_pings add column accuracy_m real;

-- 2. The latest position per van: one small row, replaced as newer points arrive.
create table dispatch.van_positions (
  id           uuid primary key default core.uuid_v7(),
  org_id       uuid not null references core.organizations(id),
  van_id       uuid not null,
  shift_id     uuid,
  at           timestamptz not null,
  point        extensions.geography(Point, 4326) not null,
  h3_r9        text not null,
  speed_mps    real,
  heading_deg  real,
  accuracy_m   real,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  unique (org_id, van_id),
  foreign key (org_id, van_id) references dispatch.vans(org_id, id),
  foreign key (org_id, shift_id) references dispatch.shifts(org_id, id)
);
create index van_positions_shift_idx on dispatch.van_positions (org_id, shift_id) where shift_id is not null;
select core.apply_tenant_rules('dispatch.van_positions');
grant select, insert, update on dispatch.van_positions to lugsy_app;

-- 3. Daily partitions, made ahead of time and dropped after the retention period. Points for a day with
--    no partition land in the default partition; that day is skipped (the default would need splitting)
--    and the default's old rows are deleted on the same schedule. Run by the workers' system role.
create or replace function dispatch.maintain_ping_partitions(p_days_ahead integer, p_keep_days integer)
returns table (created integer, dropped integer, purged integer)
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := (now() at time zone 'utc')::date;
  v_day date;
  v_name text;
  v_created integer := 0;
  v_dropped integer := 0;
  v_purged integer := 0;
  r record;
begin
  if p_days_ahead < 1 or p_days_ahead > 31 or p_keep_days < 1 or p_keep_days > 3650 then
    raise exception 'maintain_ping_partitions: days ahead must be 1-31 and keep days 1-3650';
  end if;
  for v_day in select generate_series(v_today, v_today + p_days_ahead, interval '1 day')::date loop
    v_name := 'van_pings_' || to_char(v_day, 'YYYYMMDD');
    continue when to_regclass('dispatch.' || v_name) is not null;
    begin
      execute format('create table dispatch.%I partition of dispatch.van_pings for values from (%L) to (%L)',
                     v_name, v_day::timestamp at time zone 'utc', (v_day + 1)::timestamp at time zone 'utc');
      perform core.secure_partition(('dispatch.' || v_name)::regclass);
      v_created := v_created + 1;
    exception when check_violation then
      -- The default partition already holds points for this day; leave them there.
      null;
    end;
  end loop;
  for r in
    select c.relname, pg_get_expr(c.relpartbound, c.oid) as bound
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      join pg_namespace n on n.oid = p.relnamespace
     where n.nspname = 'dispatch' and p.relname = 'van_pings' and c.relname ~ '^van_pings_\d{8}$'
  loop
    if to_date(substring(r.relname from 11 for 8), 'YYYYMMDD') < v_today - p_keep_days then
      execute format('drop table dispatch.%I', r.relname);
      v_dropped := v_dropped + 1;
    end if;
  end loop;
  delete from dispatch.van_pings_default where at < (v_today - p_keep_days)::timestamp at time zone 'utc';
  get diagnostics v_purged = row_count;
  return query select v_created, v_dropped, v_purged;
end $$;
revoke all on function dispatch.maintain_ping_partitions(integer, integer) from public;
grant execute on function dispatch.maintain_ping_partitions(integer, integer) to lugsy_system;
