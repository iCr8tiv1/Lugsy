-- API access: the login the API uses, what a signed-in user may see before choosing an organization,
-- and the standard roles and plans every organization starts with.

-- 1. lugsy_api: the only login the API uses. It holds no privileges of its own (noinherit);
--    every transaction runs `set local role lugsy_app`, so row-level security always applies.
--    No password is set here. An operator sets it once, outside the repo (docs/runbooks/database-login.md).
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'lugsy_api') then
    create role lugsy_api login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 40;
  end if;
end $$;
grant lugsy_app to lugsy_api with inherit false, set true;
alter role lugsy_api set search_path = "$user", public, extensions;
alter role lugsy_api set statement_timeout = '15s';
alter role lugsy_api set lock_timeout = '5s';
alter role lugsy_api set idle_in_transaction_session_timeout = '30s';

-- 2. User-only context (no organization selected): a user may list their own memberships and the
--    organizations they belong to. Inside an organization context these policies match nothing,
--    so every query there still sees exactly one organization.
create policy user_context_read on core.memberships for select
  using ((select core.current_org_id()) is null and user_id = (select core.current_user_id()));

create policy user_context_read on core.organizations for select
  using ((select core.current_org_id()) is null and exists (
    select 1 from core.memberships m
     where m.org_id = organizations.id and m.user_id = (select core.current_user_id()) and m.status = 'active'));

-- 3. People: the app sees a user's profile only if it is the caller's own, or the user belongs to
--    the selected organization. (Enabled, not forced: the identity sync trigger runs as the owner.)
alter table core.users enable row level security;
create policy self_read on core.users for select using (id = (select core.current_user_id()));
create policy org_member_read on core.users for select using (exists (
  select 1 from core.memberships m where m.user_id = users.id and m.org_id = (select core.current_org_id())));

-- 4. Standard plans and roles. modules/core/src/domain/standard-access.ts holds the same data;
--    the database test suite fails if they differ.
insert into core.plans (key, name, entitlements) values
  ('solo', 'Solo', '{"features":["service_studio"],"limits":{"max_vans":1,"max_seats":2,"api_rpm":120}}'),
  ('fleet', 'Fleet', '{"features":["service_studio","dispatch_board","own_brand_booking","org_units"],"limits":{"max_vans":25,"max_seats":50,"api_rpm":600}}'),
  ('network_partner', 'Network partner', '{"features":["service_studio","dispatch_board","network_jobs"],"limits":{"max_vans":10,"max_seats":20,"api_rpm":300}}'),
  ('enterprise', 'Enterprise', '{"features":["dispatch_board","service_studio","network_jobs","own_brand_booking","org_units","custom_roles","sso","api_keys","webhooks","dedicated_cell"],"limits":{"max_vans":100000,"max_seats":1000000,"api_rpm":6000}}')
on conflict (key) do nothing;

-- Standard roles have org_id null. The roles policy only accepts rows for the current organization,
-- so the table owner lifts the force for this one insert.
alter table core.roles no force row level security;
insert into core.roles (org_id, key, name, permissions) values
  (null, 'owner', 'Owner', array[
    'org.manage','members.manage','customers.read','customers.manage','quotes.create','pricing.preview','pricing.publish',
    'jobs.read','jobs.book','jobs.assign','jobs.work','jobs.manage','jobs.close','dispatch.view','dispatch.manage','vans.manage',
    'supply.read','supply.order','supply.receive','money.read','money.capture','money.refund','intel.read']),
  (null, 'manager', 'Manager', array[
    'members.manage','customers.read','customers.manage','quotes.create','pricing.preview','pricing.publish',
    'jobs.read','jobs.book','jobs.assign','jobs.work','jobs.manage','jobs.close','dispatch.view','dispatch.manage','vans.manage',
    'supply.read','supply.order','supply.receive','money.read','money.capture','intel.read']),
  (null, 'dispatcher', 'Dispatcher', array[
    'customers.read','customers.manage','quotes.create','jobs.read','jobs.book','jobs.assign','jobs.manage',
    'dispatch.view','dispatch.manage','supply.read','supply.order']),
  (null, 'technician', 'Technician', array['customers.read','jobs.read','jobs.work','supply.read','supply.receive','money.capture']),
  (null, 'bookkeeper', 'Bookkeeper', array['customers.read','jobs.read','money.read','money.refund'])
on conflict do nothing;
alter table core.roles force row level security;
