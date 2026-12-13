-- System audit (ADR 0032).
--
-- 1. Supplier orders are listed newest first, a page at a time (cursor on created_at, id), with or
--    without a status. The old (org_id, status, created_at) index served only the filtered list.
create index supplier_orders_created_idx on supply.supplier_orders (org_id, created_at desc, id desc);
create index supplier_orders_status_created_idx on supply.supplier_orders (org_id, status, created_at desc, id desc);
drop index supply.supplier_orders_status_idx;

-- 2. Duplicates of the covering indexes core.apply_tenant_rules made: each one only slowed writes.
drop index supply.supplier_orders_account_idx;
drop index supply.supplier_orders_location_idx;
drop index supply.supplier_order_lines_order_idx;
