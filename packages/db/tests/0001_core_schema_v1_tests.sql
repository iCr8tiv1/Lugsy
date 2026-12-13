-- LUGSY schema v1: tenant isolation and integrity tests.
-- Run after lugsy_schema_v1.sql. Any failure raises an exception and stops the script.
\set ON_ERROR_STOP on

-- Fixtures (as the database owner) ------------------------------------
insert into core.plans (id, key, name, entitlements) values ('00000000-0000-7000-8000-000000000001','sql_test_plan','SQL test plan','{"features":[],"limits":{"max_vans":1,"max_seats":1,"api_rpm":60}}');
insert into core.cells (key, region) values ('us-east-1','us-east') on conflict (key) do nothing;
insert into core.organizations (id, kind, name, plan_id, cell_key) values
  ('0000000a-0000-7000-8000-000000000000','fleet_operator','LUGSY Fleet','00000000-0000-7000-8000-000000000001','us-east-1'),
  ('0000000b-0000-7000-8000-000000000000','partner_company','Partner Tire Co','00000000-0000-7000-8000-000000000001','us-east-1');
insert into core.users (id, display_name) values
  ('000000a1-0000-7000-8000-000000000000','Dispatcher A'),
  ('000000b1-0000-7000-8000-000000000000','Tech B');

begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local app.user_id = '000000a1-0000-7000-8000-000000000000';
set local role lugsy_app;
insert into catalog.rule_versions (id, org_id, number, status, rules) values
  ('000000a2-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000',1,'published','{"labor":{}}');
insert into booking.customers (id, org_id, name) values
  ('000000a3-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','Customer of A');
insert into booking.vehicles (id, org_id, customer_id, year, make, model) values
  ('000000a4-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','000000a3-0000-7000-8000-000000000000',2021,'Toyota','RAV4');
insert into booking.locations (id, org_id, customer_id, address, point) values
  ('000000a5-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','000000a3-0000-7000-8000-000000000000',
   '{"line1":"1450 Oak Ridge Dr"}', 'SRID=4326;POINT(-71.06 42.36)');
insert into jobs.jobs (id, org_id, performer_org_id, customer_id, vehicle_id, location_id, rule_version_id,
                       window_start, window_end, currency) values
  ('000000a6-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','0000000b-0000-7000-8000-000000000000',
   '000000a3-0000-7000-8000-000000000000','000000a4-0000-7000-8000-000000000000','000000a5-0000-7000-8000-000000000000',
   '000000a2-0000-7000-8000-000000000000', now() + interval '1 day', now() + interval '1 day 2 hours','USD');
commit;

create or replace function pg_temp.expect_error(sql text, label text) returns void language plpgsql as $$
begin
  begin
    execute sql;
  exception when others then
    raise notice 'PASS  %  (%)', label, sqlerrm;
    return;
  end;
  raise exception 'FAIL  % : statement succeeded but should have failed', label;
end $$;

create or replace function pg_temp.expect_count(sql text, n int, label text) returns void language plpgsql as $$
declare c int;
begin
  execute sql into c;
  if c <> n then raise exception 'FAIL  % : expected %, got %', label, n, c; end if;
  raise notice 'PASS  %  (% rows)', label, c;
end $$;

-- 1. Another company sees nothing -------------------------------------
begin;
set local app.org_id = '0000000b-0000-7000-8000-000000000000';
set local role lugsy_app;
select pg_temp.expect_count('select count(*) from jobs.jobs', 0, 'partner sees no jobs before assignment');
select pg_temp.expect_count('select count(*) from booking.customers', 0, 'partner sees no customers before assignment');
select pg_temp.expect_count('select count(*) from catalog.rule_versions', 0, 'partner sees no pricing rules');
select pg_temp.expect_error($q$insert into booking.customers (org_id, name) values ('0000000a-0000-7000-8000-000000000000','Injected')$q$,
  'partner cannot write into another company');
commit;

-- 2. No context, no data ------------------------------------------------
begin;
set local role lugsy_app;
select pg_temp.expect_count('select count(*) from jobs.jobs', 0, 'no org context returns nothing');
commit;

-- 3. Assignment opens exactly one job, and only its customer, vehicle, location
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
insert into jobs.assignments (org_id, job_id, performer_org_id, performer_user_id)
values ('0000000a-0000-7000-8000-000000000000','000000a6-0000-7000-8000-000000000000',
        '0000000b-0000-7000-8000-000000000000','000000b1-0000-7000-8000-000000000000');
insert into booking.customers (org_id, name) values ('0000000a-0000-7000-8000-000000000000','Unrelated customer of A');
commit;

begin;
set local app.org_id = '0000000b-0000-7000-8000-000000000000';
set local role lugsy_app;
select pg_temp.expect_count('select count(*) from jobs.jobs', 1, 'partner sees the assigned job');
select pg_temp.expect_count('select count(*) from booking.customers', 1, 'partner sees only that job''s customer');
select pg_temp.expect_count('select count(*) from booking.locations', 1, 'partner sees only that job''s location');
select pg_temp.expect_count($q$with u as (update jobs.jobs set total_cents = 1 where id = '000000a6-0000-7000-8000-000000000000' returning 1) select count(*) from u$q$,
  0, 'partner cannot edit the owner''s job');
commit;

-- 4. Revoking the assignment closes access ----------------------------
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
update jobs.assignments set status = 'revoked' where job_id = '000000a6-0000-7000-8000-000000000000';
commit;
begin;
set local app.org_id = '0000000b-0000-7000-8000-000000000000';
set local role lugsy_app;
select pg_temp.expect_count('select count(*) from jobs.jobs', 0, 'revoked assignment hides the job again');
select pg_temp.expect_count('select count(*) from booking.customers', 0, 'revoked assignment hides the customer again');
commit;

-- 5. Job state machine, versions and events ----------------------------
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local app.user_id = '000000a1-0000-7000-8000-000000000000';
set local role lugsy_app;
select status, version from jobs.transition('000000a6-0000-7000-8000-000000000000', 'booked', 1);
select pg_temp.expect_count($q$select count(*) from core.event_log where aggregate_id = '000000a6-0000-7000-8000-000000000000'$q$,
  1, 'transition writes one event');
select pg_temp.expect_error($q$select jobs.transition('000000a6-0000-7000-8000-000000000000', 'tires_ordered', 1)$q$,
  'stale version is rejected');
select pg_temp.expect_error($q$select jobs.transition('000000a6-0000-7000-8000-000000000000', 'installed', 2)$q$,
  'illegal transition booked -> installed is rejected');
select pg_temp.expect_error($q$update jobs.jobs set status = 'closed' where id = '000000a6-0000-7000-8000-000000000000'$q$,
  'direct status update is rejected');
commit;

-- 6. Append-only records -------------------------------------------------
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
select pg_temp.expect_error($q$update core.event_log set payload = '{}'$q$, 'event log cannot be edited by the app');
reset role;
select pg_temp.expect_error($q$delete from core.event_log$q$, 'event log cannot be deleted even by the owner');
commit;

-- 7. Published pricing rules are frozen ----------------------------------
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
select pg_temp.expect_error($q$update catalog.rule_versions set rules = '{"labor":{"x":1}}' where number = 1$q$,
  'published rule version cannot be edited');
commit;

-- 8. Ledger transactions must balance --------------------------------------
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
insert into money.ledger_entries (org_id, txn_id, account, debit_cents, currency)
values ('0000000a-0000-7000-8000-000000000000','000000a7-0000-7000-8000-000000000000','cash',82244,'USD');
insert into money.ledger_entries (org_id, txn_id, account, credit_cents, currency)
values ('0000000a-0000-7000-8000-000000000000','000000a7-0000-7000-8000-000000000000','revenue.tires',59200,'USD'),
       ('0000000a-0000-7000-8000-000000000000','000000a7-0000-7000-8000-000000000000','revenue.service',23044,'USD');
commit;
\echo 'PASS  balanced ledger transaction commits'

\set ON_ERROR_STOP off
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
insert into money.ledger_entries (org_id, txn_id, account, debit_cents, currency)
values ('0000000a-0000-7000-8000-000000000000','000000a8-0000-7000-8000-000000000000','cash',100,'USD');
commit;
\set ON_ERROR_STOP on
select pg_temp.expect_count($q$select count(*) from money.ledger_entries where txn_id = '000000a8-0000-7000-8000-000000000000'$q$,
  0, 'unbalanced ledger transaction is rolled back');

-- 9b. Partitions cannot be read around the parent's row-level security
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
insert into dispatch.vans (id, org_id, name) values ('000000a9-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','Van 01');
insert into dispatch.van_pings (org_id, van_id, at, point)
values ('0000000a-0000-7000-8000-000000000000','000000a9-0000-7000-8000-000000000000', now(), 'SRID=4326;POINT(-71.06 42.36)');
commit;
begin;
set local app.org_id = '0000000b-0000-7000-8000-000000000000';
set local role lugsy_app;
select pg_temp.expect_count('select count(*) from dispatch.van_pings', 0, 'partner sees no GPS points through the parent');
select pg_temp.expect_error('select count(*) from dispatch.van_pings_default', 'app role cannot read a GPS partition directly');
select pg_temp.expect_error('select count(*) from core.event_log_default', 'app role cannot read an event log partition directly');
commit;

-- 9c. Hardening: policies use the init-plan form, functions pin search_path, tenant FKs are indexed
select pg_temp.expect_count($q$select count(*) from pg_policies
  where schemaname in ('core','catalog','booking','quote','jobs','dispatch','supply','money','messages','intel')
    and (coalesce(qual,'') || coalesce(with_check,'')) ~ 'core\.current_org_id\(\)'
    and (coalesce(qual,'') || coalesce(with_check,'')) !~* 'select core\.current_org_id\(\)'$q$,
  0, 'every policy evaluates the org once per query');
select pg_temp.expect_count($q$select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('core','catalog','booking','quote','jobs','dispatch','supply','money','messages','intel')
    and p.prokind = 'f' and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')$q$,
  0, 'every LUGSY function pins its search_path');
select pg_temp.expect_count($q$select count(*) from pg_constraint c join pg_namespace n on n.oid = c.connamespace
  where c.contype = 'f' and n.nspname in ('core','catalog','booking','quote','jobs','dispatch','supply','money','messages','intel')
    and (select a.attname from pg_attribute a where a.attrelid = c.conrelid and a.attnum = c.conkey[1]) = 'org_id'
    and not exists (select 1 from pg_index i where i.indrelid = c.conrelid
                    and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] = c.conkey)$q$,
  0, 'every tenant foreign key has a covering index');
-- Global data has no row-level security, so the app must not be able to change it (ADR 0032).
select pg_temp.expect_count($q$select count(*) from information_schema.role_table_grants g
  join pg_class c on c.oid = (quote_ident(g.table_schema) || '.' || quote_ident(g.table_name))::regclass
  where g.grantee = 'lugsy_app' and g.privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE')
    and g.table_schema in ('core','catalog','booking','quote','jobs','dispatch','supply','money','messages','intel')
    and c.relkind in ('r','p') and not c.relrowsecurity$q$,
  0, 'the app cannot change any table without row-level security');
begin;
set local role lugsy_app;
select pg_temp.expect_error($q$insert into jobs.transitions (from_status, to_status, permission) values ('booked','paid','jobs.book')$q$,
  'the app cannot add a job transition');
commit;

-- 9d. On-hand stock is a running balance that always equals the sum of the moves (ADR 0032)
begin;
set local app.org_id = '0000000a-0000-7000-8000-000000000000';
set local role lugsy_app;
insert into supply.stock_locations (id, org_id, name, kind) values
  ('000000b1-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','Supplier','supplier'),
  ('000000b2-0000-7000-8000-000000000000','0000000a-0000-7000-8000-000000000000','Hub','hub');
insert into supply.stock_moves (org_id, tire_product_id, quantity, from_location_id, to_location_id, reason) values
  ('0000000a-0000-7000-8000-000000000000', null, 4, '000000b1-0000-7000-8000-000000000000','000000b2-0000-7000-8000-000000000000','receive'),
  ('0000000a-0000-7000-8000-000000000000', null, 1, '000000b2-0000-7000-8000-000000000000','000000b1-0000-7000-8000-000000000000','return'),
  ('0000000a-0000-7000-8000-000000000000', null, 2, '000000b2-0000-7000-8000-000000000000','000000b2-0000-7000-8000-000000000000','adjust');
select pg_temp.expect_count($q$select quantity from supply.on_hand where location_id = '000000b2-0000-7000-8000-000000000000'$q$, 3, 'on-hand is the running balance of the moves');
select pg_temp.expect_count($q$select count(*) from (
    select org_id, location_id, tire_product_id, sum(q) s from (
      select org_id, to_location_id location_id, tire_product_id, quantity q from supply.stock_moves
      union all select org_id, from_location_id, tire_product_id, -quantity from supply.stock_moves) m group by 1,2,3) t
  full join supply.stock_balances b on b.org_id = t.org_id and b.location_id = t.location_id and b.tire_product_id is not distinct from t.tire_product_id
  where b.quantity is distinct from t.s::int$q$, 0, 'balances equal the sum of every move');
select pg_temp.expect_error($q$insert into supply.stock_balances (org_id, location_id, quantity) values ('0000000a-0000-7000-8000-000000000000','000000b2-0000-7000-8000-000000000000', 99)$q$,
  'the app cannot write a balance directly');
commit;

-- 9. UUIDv7 ids sort by creation time --------------------------------------
do $$
declare a uuid := core.uuid_v7(); b uuid;
begin
  perform pg_sleep(0.002);
  b := core.uuid_v7();
  if not (a < b) then raise exception 'FAIL  uuid_v7 ordering'; end if;
  if substr(a::text, 15, 1) <> '7' then raise exception 'FAIL  uuid_v7 version nibble'; end if;
  raise notice 'PASS  uuid_v7 is time-ordered and version 7';
end $$;

\echo 'ALL TESTS PASSED'
