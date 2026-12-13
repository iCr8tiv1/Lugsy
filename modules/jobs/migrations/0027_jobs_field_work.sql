-- Field work: photos and signatures in private storage, the checklist steps a technician records on
-- site, and when (by the phone's clock) a job went on the way, on site and installed.

-- 1. Photos and signatures. A row is created when the phone asks to upload (pending) and becomes stored
--    once the file is confirmed in storage. Erased rows keep their id; the file is gone.
alter table jobs.job_media
  add column status       text not null default 'pending' check (status in ('pending', 'stored', 'erased')),
  add column content_type text not null default 'application/octet-stream',
  add column bytes        integer not null default 0 check (bytes >= 0),
  add column stored_at    timestamptz,
  add column erased_at    timestamptz,
  add constraint job_media_org_id_id_key unique (org_id, id);
alter table jobs.job_media alter column content_type drop default, alter column bytes drop default;
create index job_media_job_idx on jobs.job_media (org_id, job_id);
create index job_media_taken_by_idx on jobs.job_media (taken_by) where taken_by is not null;

-- 2. Checklist steps: one row per step per job. A later recording (by the phone's clock) replaces an
--    earlier one; an older one arriving late from an offline phone is ignored.
create table jobs.job_steps (
  id           uuid primary key default core.uuid_v7(),
  org_id       uuid not null references core.organizations(id),
  job_id       uuid not null,
  step_key     text not null check (step_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  kind         text not null check (kind in ('confirm', 'measure', 'photo', 'signature')),
  value        numeric,
  media_id     uuid,
  field_at     timestamptz not null,
  recorded_by  uuid references core.users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  unique (org_id, id),
  unique (job_id, step_key),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id),
  foreign key (org_id, media_id) references jobs.job_media(org_id, id),
  check ((kind = 'measure') = (value is not null)),
  check ((kind in ('photo', 'signature')) = (media_id is not null))
);
create index job_steps_job_idx on jobs.job_steps (org_id, job_id);
create index job_steps_media_idx on jobs.job_steps (org_id, media_id) where media_id is not null;
create index job_steps_recorded_by_idx on jobs.job_steps (recorded_by) where recorded_by is not null;
select core.apply_tenant_rules('jobs.job_steps');
grant select, insert, update on jobs.job_steps to lugsy_app;

-- 3. Milestones: when the technician says the job reached each field status, by the phone's clock.
--    The status itself still changes only through jobs.transition(); this records the real-world time,
--    which differs from the time it reached the server when the phone was offline.
create table jobs.milestones (
  id           uuid primary key default core.uuid_v7(),
  org_id       uuid not null references core.organizations(id),
  job_id       uuid not null,
  status       text not null check (status in ('en_route', 'on_site', 'installed')),
  field_at     timestamptz not null,
  recorded_by  uuid references core.users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  unique (job_id, status),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
create index milestones_job_idx on jobs.milestones (org_id, job_id);
create index milestones_recorded_by_idx on jobs.milestones (recorded_by) where recorded_by is not null;
select core.apply_tenant_rules('jobs.milestones');
grant select, insert on jobs.milestones to lugsy_app;
