-- The tires an organization sells on its booking page, at its own prices. Quotes copy the price, so a
-- price change never touches a quote or job already made.

create table catalog.tire_offers (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null references core.organizations(id),
  brand            text not null check (length(brand) between 1 and 60),
  model            text not null check (length(model) between 1 and 80),
  size             text not null check (length(size) between 7 and 20),
  season           text not null check (season in ('all_season','all_weather','summer','winter','all_terrain')),
  unit_price_cents bigint not null check (unit_price_cents between 100 and 500000),
  currency         char(3) not null,
  active           boolean not null default true,
  tire_product_id  uuid references catalog.tire_products(id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  unique (org_id, id)
);
create index tire_offers_size_idx on catalog.tire_offers (org_id, size, unit_price_cents) where active;
create index tire_offers_product_idx on catalog.tire_offers (tire_product_id) where tire_product_id is not null;
select core.apply_tenant_rules('catalog.tire_offers');
grant select, insert, update on catalog.tire_offers to lugsy_app;
