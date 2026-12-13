-- Van stock: tires are loaded onto a van from a hub, and leave the van's stock when its job is
-- installed. Installed tires move to one "installed on vehicles" location per organization, so every
-- tire that leaves stock is still a stock move with somewhere to go.

alter table supply.stock_locations drop constraint stock_locations_kind_check,
  add constraint stock_locations_kind_check check (kind in ('hub', 'van', 'in_transit', 'supplier', 'disposal', 'installed'));

-- One stock location per van, and one installed location per organization, so both can be found.
create unique index stock_locations_one_per_van on supply.stock_locations (org_id, van_id) where kind = 'van';
create unique index stock_locations_one_installed on supply.stock_locations (org_id) where kind = 'installed';
