-- 1. Row-level security evaluates core.current_org_id() once per query, not once per row,
--    by wrapping it in a scalar subquery (Postgres turns it into an init plan).
-- 2. Every LUGSY function pins its search_path, so no caller can redirect what it resolves.
-- 3. Foreign keys that link rows within one company get a covering index.

-- New tenant tables and partitions get the fast form from now on.
create or replace function core.apply_tenant_rules(tbl regclass) returns void
language plpgsql set search_path = '' as $$
begin
  execute format('create trigger touch_row before update on %s for each row execute function core.touch_row()', tbl);
  execute format('alter table %s enable row level security', tbl);
  execute format('alter table %s force row level security', tbl);
  execute format($p$create policy tenant_isolation on %s
                    using (org_id = (select core.current_org_id()))
                    with check (org_id = (select core.current_org_id()))$p$, tbl);
end $$;

create or replace function core.secure_partition(p_child regclass, p_read_only boolean default false)
returns void language plpgsql set search_path = '' as $$
begin
  execute format('alter table %s enable row level security', p_child);
  execute format('alter table %s force row level security', p_child);
  if p_read_only then
    execute format('create policy tenant_read on %s for select using (org_id = (select core.current_org_id()))', p_child);
    execute format('create policy tenant_insert on %s for insert with check (org_id = (select core.current_org_id()))', p_child);
  else
    execute format($p$create policy tenant_isolation on %s
                      using (org_id = (select core.current_org_id()))
                      with check (org_id = (select core.current_org_id()))$p$, p_child);
  end if;
  execute format('revoke all on %s from lugsy_app', p_child);
end $$;

-- Rewrite every existing policy in the LUGSY schemas to the init-plan form.
do $$
declare
  p record;
  v_using text;
  v_check text;
begin
  for p in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname in ('core','catalog','booking','quote','jobs','dispatch','supply','money','intel')
    order by schemaname, tablename, policyname
  loop
    v_using := replace(p.qual, 'core.current_org_id()', '(select core.current_org_id())');
    v_check := replace(p.with_check, 'core.current_org_id()', '(select core.current_org_id())');
    if v_using is distinct from p.qual then
      execute format('alter policy %I on %I.%I using (%s)', p.policyname, p.schemaname, p.tablename, v_using);
    end if;
    if v_check is distinct from p.with_check then
      execute format('alter policy %I on %I.%I with check (%s)', p.policyname, p.schemaname, p.tablename, v_check);
    end if;
  end loop;
end $$;

-- Pin search_path on every function that did not already set one.
alter function core.current_org_id() set search_path = '';
alter function core.current_user_id() set search_path = '';
alter function core.uuid_v7() set search_path = '';
alter function core.touch_row() set search_path = '';
alter function core.block_change() set search_path = '';
alter function catalog.freeze_published() set search_path = '';
alter function jobs.guard_status() set search_path = '';
alter function jobs.transition(uuid, text, integer, jsonb) set search_path = '';
alter function money.check_balanced() set search_path = '';

-- Covering indexes for tenant-scoped foreign keys (those starting with org_id) and user links
-- that are queried often. Skips any foreign key that already has an index with the same leading columns.
do $$
declare
  fk record;
  cols text;
begin
  for fk in
    select c.conrelid, c.conname, c.conkey
    from pg_constraint c
    join pg_namespace n on n.oid = c.connamespace
    where c.contype = 'f'
      and n.nspname in ('core','catalog','booking','quote','jobs','dispatch','supply','money','intel')
      and (
        (select a.attname from pg_attribute a where a.attrelid = c.conrelid and a.attnum = c.conkey[1]) = 'org_id'
        or c.conname in ('memberships_user_id_fkey', 'jobs_assigned_user_id_fkey', 'shifts_user_id_fkey',
                         'payouts_payee_org_id_fkey', 'org_relationships_related_org_id_fkey')
      )
      and array_length(c.conkey, 1) >= 1
    order by c.conrelid::regclass::text, c.conname
  loop
    if not exists (
      select 1 from pg_index i
      where i.indrelid = fk.conrelid
        and (i.indkey::int2[])[0:array_length(fk.conkey, 1) - 1] = fk.conkey
    ) then
      select string_agg(quote_ident(a.attname), ', ' order by k.ord) into cols
      from unnest(fk.conkey) with ordinality as k(attnum, ord)
      join pg_attribute a on a.attrelid = fk.conrelid and a.attnum = k.attnum;
      execute format('create index on %s (%s)', fk.conrelid::regclass, cols);
    end if;
  end loop;
end $$;
