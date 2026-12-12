-- Booking: tire sizes on vehicles (what the customer actually runs, which may differ from the
-- factory spec), and indexes for finding a customer by name, email or phone while on a call.
-- Expand-only: new nullable columns and new indexes.

create extension if not exists pg_trgm with schema extensions;

alter table booking.vehicles
  add column front_tire_size text,
  add column rear_tire_size text;   -- null when the rear matches the front

create index customers_name_trgm_idx on booking.customers using gin (lower(name) extensions.gin_trgm_ops);
create index customers_org_email_idx on booking.customers (org_id, lower(email)) where email is not null;
create index customers_org_phone_idx on booking.customers (org_id, phone) where phone is not null;
