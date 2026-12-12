-- Capacity held for an online booking while the customer saves a card. A hold counts against its
-- window until it expires or is released; when the booking becomes a job, the job takes its place.

create table dispatch.holds (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null references core.organizations(id),
  window_start  timestamptz not null,
  window_end    timestamptz not null,
  rim_in        numeric(4,1),
  expires_at    timestamptz not null,
  released_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id),
  check (window_end > window_start),
  check (expires_at > created_at)
);
create index holds_live_idx on dispatch.holds (org_id, window_start, window_end) where released_at is null;
select core.apply_tenant_rules('dispatch.holds');
grant select, insert, update on dispatch.holds to lugsy_app;
