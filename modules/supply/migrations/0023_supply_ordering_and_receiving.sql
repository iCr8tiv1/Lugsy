-- Supply: ordering a job's tires from a distributor with deadlines, and receiving them at the hub.

-- 1. Distributor accounts: a display name, settings (lead times, auto-ordering), one default per
--    organization, and the stock location that stands for the distributor in stock moves.
alter table supply.distributor_accounts
  add column name text not null default 'Distributor' check (length(name) between 1 and 80),
  add column settings jsonb not null default '{}'::jsonb,
  add column is_default boolean not null default false,
  add column supplier_location_id uuid,
  add constraint distributor_accounts_supplier_location_fk foreign key (org_id, supplier_location_id) references supply.stock_locations(org_id, id);
create unique index distributor_accounts_one_default on supply.distributor_accounts (org_id) where is_default and is_active;
create index distributor_accounts_supplier_location_idx on supply.distributor_accounts (org_id, supplier_location_id) where supplier_location_id is not null;

-- 2. Stock locations: one default hub per organization, where ordered tires are delivered.
alter table supply.stock_locations add column is_default_hub boolean not null default false,
  add constraint default_hub_is_a_hub check (not is_default_hub or kind = 'hub');
create unique index stock_locations_one_default_hub on supply.stock_locations (org_id) where is_default_hub;
create index stock_locations_van_idx on supply.stock_locations (org_id, van_id) where van_id is not null;

-- 3. Supplier orders: the job they are for, their deadlines, and when each step happened. A job has at
--    most one live order.
alter table supply.supplier_orders
  add column job_id uuid,
  add column confirm_by timestamptz,
  add column receive_by timestamptz,
  add column late_at timestamptz,
  add column placed_at timestamptz,
  add column confirmed_at timestamptz,
  add column received_at timestamptz,
  add column cancelled_at timestamptz,
  add constraint supplier_orders_job_fk foreign key (org_id, job_id) references jobs.jobs(org_id, id),
  add constraint supplier_orders_deadlines check (confirm_by is null or receive_by is null or confirm_by <= receive_by);
create unique index supplier_orders_one_live_per_job on supply.supplier_orders (org_id, job_id)
  where job_id is not null and status not in ('cancelled', 'returned');
create index supplier_orders_status_idx on supply.supplier_orders (org_id, status, created_at);
create index supplier_orders_account_idx on supply.supplier_orders (org_id, distributor_account_id);
create index supplier_orders_location_idx on supply.supplier_orders (org_id, deliver_to_location_id);
create index supplier_orders_due_idx on supply.supplier_orders (receive_by) where late_at is null and status in ('draft', 'placed', 'confirmed', 'shipped');

alter table supply.supplier_order_lines
  add column received_quantity integer not null default 0 check (received_quantity >= 0),
  add constraint received_within_ordered check (received_quantity <= quantity);
create index supplier_order_lines_order_idx on supply.supplier_order_lines (org_id, supplier_order_id);
create index supplier_order_lines_job_idx on supply.supplier_order_lines (org_id, job_id) where job_id is not null;

-- 4. Deadlines: the workers may see which organizations have orders past a deadline not yet flagged,
--    and nothing else; flagging runs inside each organization, with events.
grant usage on schema supply to lugsy_system;
grant select (org_id, status, confirm_by, receive_by, late_at) on supply.supplier_orders to lugsy_system;
create policy worker_due on supply.supplier_orders for select to lugsy_system using (
  late_at is null and (
    (status in ('draft', 'placed') and confirm_by < now())
    or (status in ('draft', 'placed', 'confirmed', 'shipped') and receive_by < now())));
