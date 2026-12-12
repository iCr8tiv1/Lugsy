-- Job exceptions raised by supply: tires late, or tires the catalog cannot identify. At most one open
-- exception of each kind per job, so a repeated check never piles up duplicates.

alter table jobs.exceptions drop constraint exceptions_code_check;
alter table jobs.exceptions add constraint exceptions_code_check check (code in (
  'wrong_tire','no_fit','lock_key_missing','customer_absent','unsafe_site','weather','wheel_damage',
  'van_breakdown','running_late','tires_late','tires_unmatched','other'));
create unique index exceptions_one_open_per_code on jobs.exceptions (org_id, job_id, code) where status = 'open';
create index exceptions_job_idx on jobs.exceptions (org_id, job_id);
