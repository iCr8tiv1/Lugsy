-- Partitions are tables too. Row-level security on a partitioned parent does not cover
-- a query that names a partition directly, so every partition gets its own policy and
-- the app role gets no direct access to partitions at all: it reads through the parent.

create or replace function core.secure_partition(p_child regclass, p_read_only boolean default false)
returns void language plpgsql as $$
begin
  execute format('alter table %s enable row level security', p_child);
  execute format('alter table %s force row level security', p_child);
  if p_read_only then
    execute format('create policy tenant_read on %s for select using (org_id = core.current_org_id())', p_child);
    execute format('create policy tenant_insert on %s for insert with check (org_id = core.current_org_id())', p_child);
  else
    execute format($p$create policy tenant_isolation on %s
                      using (org_id = core.current_org_id())
                      with check (org_id = core.current_org_id())$p$, p_child);
  end if;
  execute format('revoke all on %s from lugsy_app', p_child);
end $$;

comment on function core.secure_partition(regclass, boolean) is
  'Call for every new partition (event_log monthly, van_pings daily). Rows still flow through the parent.';

select core.secure_partition('core.event_log_default', true);
select core.secure_partition('dispatch.van_pings_default');
