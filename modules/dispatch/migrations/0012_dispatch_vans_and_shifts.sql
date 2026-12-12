-- Dispatch: who works when, in which van. The database refuses overlapping shifts for one technician
-- and double-booked vans, so two dispatchers planning at once cannot create a conflict.

create extension if not exists btree_gist with schema extensions;

alter table dispatch.shifts
  add column cancelled_at timestamptz,
  add constraint shift_has_length check (planned_end > planned_start),
  add constraint shift_at_most_16_hours check (planned_end - planned_start <= interval '16 hours');

alter table dispatch.shifts add constraint no_overlapping_shifts_per_technician
  exclude using gist (org_id with =, user_id with =, tstzrange(planned_start, planned_end) with &&)
  where (cancelled_at is null);

alter table dispatch.shifts add constraint no_double_booked_vans
  exclude using gist (org_id with =, van_id with =, tstzrange(planned_start, planned_end) with &&)
  where (cancelled_at is null and van_id is not null);

create index shifts_window_idx on dispatch.shifts (org_id, planned_start, id);
