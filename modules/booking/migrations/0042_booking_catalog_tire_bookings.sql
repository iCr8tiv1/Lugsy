-- An online booking is for either one of the company's own tire offers or a catalog tire priced by the
-- company's catalog rules (ADR 0035). Expand only: existing bookings all name an offer.
alter table booking.online_bookings
  alter column offer_id drop not null,
  add column tire_product_id uuid references catalog.tire_products(id),
  add constraint online_bookings_one_tire check ((offer_id is null) <> (tire_product_id is null));
