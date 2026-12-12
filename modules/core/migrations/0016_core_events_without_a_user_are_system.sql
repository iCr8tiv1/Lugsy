-- Events written with no signed-in user (provider webhooks, background workers, database functions
-- such as jobs.transition() called from them) are recorded as 'system', not as an anonymous 'user'.
-- Same signature as before; only the actor rule changes.
create or replace function core.emit(
  p_aggregate_type text, p_aggregate_id uuid, p_event_type text, p_payload jsonb,
  p_actor_kind text default 'user', p_event_version int default 1
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := core.uuid_v7();
  v_at timestamptz := now();
  -- An event with no signed-in user behind it (webhooks, workers, the database itself) is a system event.
  v_actor text := case when p_actor_kind = 'user' and core.current_user_id() is null then 'system' else p_actor_kind end;
begin
  if core.current_org_id() is null then
    raise exception 'app.org_id is not set';
  end if;
  insert into core.event_log (id, org_id, aggregate_type, aggregate_id, event_type, event_version,
                              payload, actor_user_id, actor_kind, occurred_at, correlation_id)
  values (v_id, core.current_org_id(), p_aggregate_type, p_aggregate_id, p_event_type, p_event_version,
          p_payload, core.current_user_id(), v_actor, v_at,
          nullif(current_setting('app.correlation_id', true), '')::uuid);
  insert into core.outbox (event_id, occurred_at, topic) values (v_id, v_at, p_event_type);
  return v_id;
end $$;

