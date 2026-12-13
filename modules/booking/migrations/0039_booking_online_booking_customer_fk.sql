-- System audit (ADR 0032): an online booking's customer is in the same module, so it gets the same
-- tenant-safe foreign key as every other reference (rule 2). Customers are never deleted (erasure
-- clears their details in place), so the key cannot block erasure. Added unvalidated, then validated,
-- so existing rows are checked without holding a long lock.
alter table booking.online_bookings
  add constraint online_bookings_customer_fk foreign key (org_id, customer_id) references booking.customers (org_id, id) not valid;
alter table booking.online_bookings validate constraint online_bookings_customer_fk;
