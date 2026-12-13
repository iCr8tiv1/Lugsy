-- System audit (ADR 0032).
--
-- 1. The job lifecycle is global reference data, shared by every company, so the app may read it and
--    never change it (rule 2). The first schema granted the app writes on every table in the jobs
--    schema, which included these two tables: a bug or injection in one company's request could have
--    let booked become paid without a payment, for everyone. Changes to the lifecycle come only from
--    migrations.
revoke insert, update, delete, truncate on jobs.statuses, jobs.transitions from lugsy_app;

-- 2. "Is this technician busy then?" is asked on every booking, assignment and plan. The old index
--    covered only the technician, so the query read every job they ever had. This one covers active
--    jobs only, in window order, and stays small as history grows.
create index jobs_assigned_active_idx on jobs.jobs (org_id, assigned_user_id, window_start)
  where assigned_user_id is not null
    and status in ('booked','tires_ordered','tires_received','assigned','en_route','on_site','on_hold','rescheduled');
drop index jobs.jobs_assigned_user_id_idx;

-- 3. Problems are listed newest first per status, a page at a time (cursor on created_at, id).
create index exceptions_status_created_idx on jobs.exceptions (org_id, status, created_at desc, id desc);
drop index jobs.exceptions_org_id_status_idx;

-- 4. Duplicates of the covering indexes core.apply_tenant_rules made: each one only slowed writes.
drop index jobs.exceptions_job_idx;
drop index jobs.job_media_job_idx;
