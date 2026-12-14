-- Vehicle fitment and the tire and wheel catalog (ADR 0035).
-- Global reference data, like catalog.tire_products: no org_id, every company reads it, and only the
-- workers' catalog sync (lugsy_system) writes it. Each row names the source it came from, so a sample
-- catalog and a provider's never mix, and a source's rows it no longer sends are switched off, not deleted
-- (quotes and jobs keep pointing at them).

-- 1. Where catalog rows come from. A sample source is labelled as one wherever it shows.
create table catalog.sources (
  code        text primary key check (code ~ '^[a-z][a-z0-9_]{1,30}$'),
  name        text not null check (length(name) between 1 and 80),
  kind        text not null check (kind in ('sample', 'provider')),
  synced_at   timestamptz,
  created_at  timestamptz not null default now()
);

-- 2. Vehicles: one row per year, make, model and trim, with its hub and the wheels it takes.
create table catalog.vehicles (
  id                  uuid primary key default core.uuid_v7(),
  source              text not null references catalog.sources(code),
  source_ref          text not null check (length(source_ref) between 1 and 120),
  year                smallint not null check (year between 1950 and 2100),
  make                text not null check (length(make) between 1 and 60),
  model               text not null check (length(model) between 1 and 80),
  trim                text not null check (length(trim) between 1 and 80),
  bolt_pattern        text not null check (bolt_pattern ~ '^[3-8]x[0-9]{2,3}(\.[0-9])?$'),
  center_bore_mm      numeric(5, 1) not null check (center_bore_mm > 0),
  lug_thread          text check (length(lug_thread) <= 20),
  wheel_diameter_min  numeric(3, 1),
  wheel_diameter_max  numeric(3, 1),
  wheel_width_min     numeric(3, 1),
  wheel_width_max     numeric(3, 1),
  offset_min_mm       smallint,
  offset_max_mm       smallint,
  active              boolean not null default true,
  seen_at             timestamptz not null default now(),
  unique (source, source_ref),
  check (wheel_diameter_min is null or wheel_diameter_max is null or wheel_diameter_min <= wheel_diameter_max),
  check (wheel_width_min is null or wheel_width_max is null or wheel_width_min <= wheel_width_max),
  check (offset_min_mm is null or offset_max_mm is null or offset_min_mm <= offset_max_mm)
);
-- The booking site's pickers: years, then makes in a year, models, trims.
create index vehicles_pick_idx on catalog.vehicles (source, year, make, model, trim) where active;

-- Factory and optional tire sizes. A staggered vehicle has front and rear rows instead of 'both'.
create table catalog.vehicle_sizes (
  vehicle_id    uuid not null references catalog.vehicles(id) on delete cascade,
  position      text not null check (position in ('both', 'front', 'rear')),
  size          text not null check (length(size) between 7 and 20),
  oe            boolean not null,
  load_index    smallint check (load_index between 50 and 150),
  speed_rating  text check (length(speed_rating) <= 3),
  primary key (vehicle_id, position, size)
);

-- 3. Tires: the existing table gains its source, a list price and what a customer compares on.
alter table catalog.tire_products
  add column source      text references catalog.sources(code),
  add column source_ref  text check (length(source_ref) between 1 and 120),
  add column utqg        text check (length(utqg) <= 20),
  add column list_cents  bigint check (list_cents > 0),
  add column currency    char(3),
  add column image_url   text check (image_url ~ '^https://'),
  add column active      boolean not null default true,
  add column seen_at     timestamptz,
  add constraint tire_products_list_has_currency check ((list_cents is null) = (currency is null)),
  add constraint tire_products_source_has_ref check ((source is null) = (source_ref is null));
create unique index tire_products_source_idx on catalog.tire_products (source, source_ref) where source is not null;
create index tire_products_for_sale_idx on catalog.tire_products (size) where active and list_cents is not null;

-- 4. Wheels.
create table catalog.wheel_products (
  id              uuid primary key default core.uuid_v7(),
  source          text not null references catalog.sources(code),
  source_ref      text not null check (length(source_ref) between 1 and 120),
  brand           text not null check (length(brand) between 1 and 60),
  model           text not null check (length(model) between 1 and 80),
  finish          text not null check (length(finish) between 1 and 60),
  diameter_in     numeric(3, 1) not null check (diameter_in between 12 and 30),
  width_in        numeric(3, 1) not null check (width_in between 4 and 16),
  bolt_patterns   text[] not null check (cardinality(bolt_patterns) between 1 and 4),
  offset_mm       smallint not null check (offset_mm between -100 and 100),
  center_bore_mm  numeric(5, 1) not null check (center_bore_mm > 0),
  load_rating_kg  integer check (load_rating_kg > 0),
  list_cents      bigint not null check (list_cents > 0),
  currency        char(3) not null,
  image_url       text check (image_url ~ '^https://'),
  identifiers     jsonb not null default '{}'::jsonb,
  active          boolean not null default true,
  seen_at         timestamptz not null default now(),
  created_at      timestamptz not null default now(),
  unique (source, source_ref)
);
create index wheel_products_pattern_idx on catalog.wheel_products using gin (bolt_patterns) where active;

-- 5. Access. Companies read; only the sync writes. No row-level security: nothing here belongs to a company.
grant select on catalog.sources, catalog.vehicles, catalog.vehicle_sizes, catalog.wheel_products to lugsy_app;
revoke insert, update, delete, truncate on catalog.sources, catalog.vehicles, catalog.vehicle_sizes, catalog.wheel_products from lugsy_app;
grant usage on schema catalog to lugsy_system;
grant select, insert, update on catalog.sources, catalog.vehicles, catalog.wheel_products to lugsy_system;
grant select, insert, delete on catalog.vehicle_sizes to lugsy_system;
grant select, insert, update on catalog.tire_products to lugsy_system;
