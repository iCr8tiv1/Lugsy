-- Core changes that the booking work (migration 0008) relies on.

-- 1. Erasing a customer's personal details is its own permission. Only owners hold it by default.
alter table core.roles no force row level security;
update core.roles set permissions = permissions || array['customers.erase']
 where org_id is null and key = 'owner' and not ('customers.erase' = any(permissions));
alter table core.roles force row level security;

-- 2. Every event records the request that caused it, so one id traces API call → change → event.
--    event_log.correlation_id has existed since 0001; core.emit now fills it from app.correlation_id,
--    which the API sets at the start of each transaction.

create or replace function core.emit(
  p_aggregate_type text, p_aggregate_id uuid, p_event_type text, p_payload jsonb,
  p_actor_kind text default 'user', p_event_version int default 1
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := core.uuid_v7();
  v_at timestamptz := now();
begin
  if core.current_org_id() is null then
    raise exception 'app.org_id is not set';
  end if;
  insert into core.event_log (id, org_id, aggregate_type, aggregate_id, event_type, event_version,
                              payload, actor_user_id, actor_kind, occurred_at, correlation_id)
  values (v_id, core.current_org_id(), p_aggregate_type, p_aggregate_id, p_event_type, p_event_version,
          p_payload, core.current_user_id(), p_actor_kind, v_at,
          nullif(current_setting('app.correlation_id', true), '')::uuid);
  insert into core.outbox (event_id, occurred_at, topic) values (v_id, v_at, p_event_type);
  return v_id;
end $$;
