-- Step 17: whether a customer agreed to text messages about their bookings (ADR 0028). Off unless they
-- said yes: on the booking form, or to the office, which records it. Email about a booking needs no
-- separate agreement; marketing stays under marketing_ok.
alter table booking.customers add column texts_ok boolean not null default false;
