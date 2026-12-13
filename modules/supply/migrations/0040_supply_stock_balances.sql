-- System audit (ADR 0032): on-hand stock from a running balance, not a sum of all history.
--
-- supply.on_hand added up every stock move a company ever made, on every read: the Tires screen,
-- loading a van, installs and reorder suggestions. That stays fast for one van and becomes millions
-- of rows a year for a large fleet. The moves stay the record (append-only, never edited); this table
-- keeps their running total per location and tire, updated in the same transaction as each move by a
-- trigger, so on_hand reads one row per location and tire however long the history.
--
-- Nobody writes balances directly: the app may only read them, and the trigger is the one writer. A
-- balance can never drift from the moves, because a move cannot be changed or deleted
-- (core.block_change) and every insert passes through the trigger.

create table supply.stock_balances (
  org_id            uuid not null references core.organizations(id),
  location_id       uuid not null,
  -- Null for old casings, as on the moves.
  tire_product_id   uuid references catalog.tire_products(id),
  quantity          integer not null,
  updated_at        timestamptz not null default now(),
  version           integer not null default 1,
  constraint stock_balances_one_per_tire unique nulls not distinct (org_id, location_id, tire_product_id),
  foreign key (org_id, location_id) references supply.stock_locations(org_id, id)
);
select core.apply_tenant_rules('supply.stock_balances');
create index stock_balances_product_idx on supply.stock_balances (org_id, tire_product_id);
grant select on supply.stock_balances to lugsy_app;

create function supply.apply_stock_move() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- A move within one location changes nothing (and one statement may not update a row twice).
  if new.from_location_id = new.to_location_id then return null; end if;
  insert into supply.stock_balances as b (org_id, location_id, tire_product_id, quantity)
  values (new.org_id, new.to_location_id, new.tire_product_id, new.quantity), (new.org_id, new.from_location_id, new.tire_product_id, -new.quantity)
  on conflict (org_id, location_id, tire_product_id) do update set quantity = b.quantity + excluded.quantity;
  return null;
end $$;
revoke all on function supply.apply_stock_move() from public;

create trigger apply_to_balance after insert on supply.stock_moves
  for each row execute function supply.apply_stock_move();

-- Moves already recorded (none on staging today) become their balances.
insert into supply.stock_balances (org_id, location_id, tire_product_id, quantity)
select org_id, location_id, tire_product_id, sum(qty)::integer
  from (select org_id, to_location_id as location_id, tire_product_id, quantity as qty from supply.stock_moves
        union all
        select org_id, from_location_id, tire_product_id, -quantity from supply.stock_moves) m
 group by org_id, location_id, tire_product_id;

-- Same columns, same meaning, same row-level security (the caller's): only the source changes.
create or replace view supply.on_hand with (security_invoker = true) as
  select org_id, location_id, tire_product_id, quantity from supply.stock_balances;
