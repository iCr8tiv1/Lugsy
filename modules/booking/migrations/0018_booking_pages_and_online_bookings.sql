-- Online booking: each organization's public booking page, and the bookings customers start on it.

-- 1. The booking page: its address (slug) and how it offers time. One per organization.
create table booking.booking_pages (
  org_id      uuid primary key references core.organizations(id),
  slug        text not null unique check (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$'),
  enabled     boolean not null default false,
  settings    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  version     integer not null default 1
);
select core.apply_tenant_rules('booking.booking_pages');
grant select, insert, update on booking.booking_pages to lugsy_app;

-- Finds the organization behind an enabled page. The only way a request with no organization learns
-- one; it reveals nothing else and nothing for disabled pages or inactive organizations.
create function booking.org_for_page(p_slug text) returns uuid
language sql stable security definer set search_path = '' as $$
  select p.org_id
    from booking.booking_pages p
    join core.organizations o on o.id = p.org_id
   where p.slug = p_slug and p.enabled and o.status = 'active'
$$;
revoke all on function booking.org_for_page(text) from public;
grant execute on function booking.org_for_page(text) to lugsy_app;

-- 2. A booking a customer started online. It holds a window while the customer saves a card, then
--    becomes a customer, vehicle, location, quote and job in one step. `details` keeps the contact,
--    vehicle and address only until then: confirming moves them into the customer record and clears
--    them here, and the retention worker clears them from bookings never confirmed.
create table booking.online_bookings (
  id                uuid primary key default core.uuid_v7(),
  org_id            uuid not null references core.organizations(id),
  idempotency_key   text not null check (length(idempotency_key) between 8 and 200),
  request_hash      text not null,
  status            text not null default 'awaiting_card' check (status in ('awaiting_card','confirmed','expired','failed')),
  failure_code      text,
  window_start      timestamptz not null,
  window_end        timestamptz not null,
  offer_id          uuid not null,
  tire_count        integer not null check (tire_count between 1 and 6),
  unit_price_cents  bigint not null check (unit_price_cents >= 0),
  total_cents       bigint not null check (total_cents >= 0),
  currency          char(3) not null,
  hold_id           uuid not null,
  card_setup_id     uuid,
  details           jsonb,
  customer_id       uuid,
  job_id            uuid,
  expires_at        timestamptz not null,
  confirmed_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  version           integer not null default 1,
  unique (org_id, id),
  unique (org_id, idempotency_key),
  check (window_end > window_start),
  check (status <> 'confirmed' or (customer_id is not null and job_id is not null and confirmed_at is not null and details is null))
);
create index online_bookings_retention_idx on booking.online_bookings (created_at) where details is not null and status <> 'confirmed';
create index online_bookings_customer_idx on booking.online_bookings (org_id, customer_id) where customer_id is not null;
select core.apply_tenant_rules('booking.online_bookings');
grant select, insert, update on booking.online_bookings to lugsy_app;

-- 3. Retention: the workers may see which organizations have bookings abandoned for a day, and nothing
--    else. Each organization's bookings are then expired inside that organization, with events.
grant usage on schema booking to lugsy_system;
grant select (org_id, status, expires_at) on booking.online_bookings to lugsy_system;
create policy worker_abandoned on booking.online_bookings for select to lugsy_system
  using (status = 'awaiting_card' and expires_at < now() - interval '24 hours');
