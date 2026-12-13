-- Step 17: a private link that lets the customer follow their job (ADR 0028).
--
-- One link per job, made the first time a message needs it, so a resent message carries the same link.
-- The token is 24 random bytes (32 base64url characters). It shows only the job's progress, the
-- technician's first name and, while they are on the way, where the van is: no name, address or price.

create table jobs.tracking_links (
  id          uuid primary key default core.uuid_v7(),
  org_id      uuid not null references core.organizations(id),
  job_id      uuid not null,
  token       text not null unique check (token ~ '^[A-Za-z0-9_-]{32}$'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  version     integer not null default 1,
  unique (org_id, id),
  unique (org_id, job_id),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id)
);
select core.apply_tenant_rules('jobs.tracking_links');
grant select, insert on jobs.tracking_links to lugsy_app;

-- The only way a request with no organization learns which job a link points to. Nothing for an
-- inactive organization, and nothing three days after a finished job last changed.
create function jobs.tracking_target(p_token text) returns table (org_id uuid, job_id uuid)
language sql stable security definer set search_path = '' as $$
  select t.org_id, t.job_id
    from jobs.tracking_links t
    join jobs.jobs j on j.org_id = t.org_id and j.id = t.job_id
    join core.organizations o on o.id = t.org_id
   where t.token = p_token
     and o.status = 'active'
     and (j.status not in ('installed', 'paid', 'closed', 'cancelled', 'failed') or j.updated_at > now() - interval '3 days')
$$;
revoke all on function jobs.tracking_target(text) from public;
grant execute on function jobs.tracking_target(text) to lugsy_app;
