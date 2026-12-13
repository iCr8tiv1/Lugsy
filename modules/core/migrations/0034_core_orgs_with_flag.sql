-- Step 18 (ADR 0029): which organizations have a flag on, for worker sweeps that run per organization
-- (Intelligence v0's suggestions). Same rules as core.flags_for_org: deny wins, then on for everyone,
-- the allow list, or the stable rollout bucket. Only active organizations. The system role gets ids,
-- nothing else; the work then runs inside each organization.

create function core.orgs_with_flag(p_key text, p_limit integer default 500) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select o.id
    from core.organizations o
    join core.feature_flags f on f.key = p_key
   where o.status = 'active'
     and not (o.id = any (f.deny_orgs))
     and (f.enabled
          or o.id = any (f.allow_orgs)
          or (f.rollout_percent > 0
              and (('x' || substr(md5(f.key || ':' || o.id::text), 1, 8))::bit(32)::bigint % 100) < f.rollout_percent))
   order by o.id
   limit greatest(1, least(p_limit, 5000))
$$;
revoke all on function core.orgs_with_flag(text, integer) from public;
grant execute on function core.orgs_with_flag(text, integer) to lugsy_system;
