-- Step 18: feature flags (ADR 0029). Switches for work that is built but not on for everyone yet.
--
-- The rules are data: on for all, on for listed organizations, on for a share of organizations
-- (a stable bucket from the flag and the organization's id), and off for listed organizations, which
-- wins over everything. LUGSY's operators change them; the app only asks which flags are on for an
-- organization its caller belongs to, through core.flags_for_org. Every change is logged.

create table core.feature_flags (
  key              text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  description      text not null check (length(description) between 3 and 300),
  enabled          boolean not null default false,
  rollout_percent  smallint not null default 0 check (rollout_percent between 0 and 100),
  allow_orgs       uuid[] not null default '{}',
  deny_orgs        uuid[] not null default '{}',
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1
);
create trigger touch_row before update on core.feature_flags for each row execute function core.touch_row();
-- No policies: nothing reads the table directly except its owner. The app asks through the function.
alter table core.feature_flags enable row level security;
alter table core.feature_flags force row level security;

-- Who changed what, kept for good: flags decide what customers see.
create table core.feature_flag_changes (
  id          uuid primary key default core.uuid_v7(),
  key         text not null,
  before      jsonb,
  after       jsonb,
  changed_by  text not null default current_user,
  changed_at  timestamptz not null default now()
);
alter table core.feature_flag_changes enable row level security;
alter table core.feature_flag_changes force row level security;

create function core.log_feature_flag_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into core.feature_flag_changes (key, before, after)
  values (coalesce(new.key, old.key),
          case when tg_op = 'INSERT' then null else to_jsonb(old) end,
          case when tg_op = 'DELETE' then null else to_jsonb(new) end);
  return null;
end $$;
create trigger log_change after insert or update or delete on core.feature_flags
  for each row execute function core.log_feature_flag_change();

-- The flags on for an organization, for its own requests or for a member listing their organizations.
-- A stable bucket: the first 32 bits of md5(flag:org) modulo 100, so a company keeps its answer as the
-- share grows from 10% to 50%.
create function core.flags_for_org(p_org uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(f.key order by f.key), '{}')
    from core.feature_flags f
   where (p_org = core.current_org_id()
          or exists (select 1 from core.memberships m
                      where m.org_id = p_org and m.user_id = core.current_user_id() and m.status = 'active'))
     and not (p_org = any (f.deny_orgs))
     and (f.enabled
          or p_org = any (f.allow_orgs)
          or (f.rollout_percent > 0
              and (('x' || substr(md5(f.key || ':' || p_org::text), 1, 8))::bit(32)::bigint % 100) < f.rollout_percent))
$$;
revoke all on function core.flags_for_org(uuid) from public;
grant execute on function core.flags_for_org(uuid) to lugsy_app;
revoke all on function core.log_feature_flag_change() from public;

insert into core.feature_flags (key, description) values
  ('console', 'The office console: dispatch board, jobs, customers, team, vans and shifts, Service Studio.'),
  ('booking_site', 'The customer booking site for companies with a booking page.'),
  ('intel_suggestions', 'Rule-based suggestions for the office: jobs at risk of running late, tires to reorder.');
