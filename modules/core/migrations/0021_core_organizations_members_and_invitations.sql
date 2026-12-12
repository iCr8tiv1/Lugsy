-- Organizations people create themselves, the members they bring in, and invitations by email.
-- Sign-up and accepting an invitation happen before the person belongs to the organization, so they
-- run in narrow security-definer functions; everything else is ordinary tenant work under RLS.

-- 1. A home for new organizations: the default cell.
alter table core.cells add column is_default boolean not null default false;
create unique index cells_one_default on core.cells (is_default) where is_default;
insert into core.cells (key, region, is_default) values ('us-east-1', 'us-east', true)
  on conflict (key) do update set is_default = true;

-- 2. Who created an organization, and with which request, so a retried sign-up returns the same one.
alter table core.organizations
  add column created_by uuid references core.users(id),
  add column creation_key text check (creation_key is null or length(creation_key) between 8 and 200);
create unique index organizations_creation_key on core.organizations (created_by, creation_key) where creation_key is not null;
create index organizations_created_by on core.organizations (created_by) where created_by is not null;

-- Members with org.manage may rename the organization and set its time zone; nothing else changes here.
grant update (name, time_zone) on core.organizations to lugsy_app;

-- 3. Invitations: an email address, the roles it will get, and how long it stands.
create table core.invitations (
  id           uuid primary key default core.uuid_v7(),
  org_id       uuid not null references core.organizations(id),
  email        text not null check (email = lower(email) and length(email) between 3 and 254),
  role_keys    text[] not null check (cardinality(role_keys) between 1 and 5),
  status       text not null default 'pending' check (status in ('pending','accepted','declined','revoked')),
  invited_by   uuid not null references core.users(id),
  accepted_by  uuid references core.users(id),
  expires_at   timestamptz not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  unique (org_id, id),
  check (status <> 'accepted' or accepted_by is not null)
);
create unique index invitations_one_pending on core.invitations (org_id, email) where status = 'pending';
create index invitations_email_idx on core.invitations (email) where status = 'pending';
create index invitations_invited_by_idx on core.invitations (invited_by);
create index invitations_accepted_by_idx on core.invitations (accepted_by) where accepted_by is not null;
select core.apply_tenant_rules('core.invitations');
grant select, insert, update on core.invitations to lugsy_app;

-- 4. Every organization keeps at least one active owner. A per-organization lock makes two owners
--    stepping down at the same moment take turns, so the second one sees the first's change.
create function core.keep_an_owner() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.status = 'active' and 'owner' = any(old.role_keys)
     and (tg_op = 'DELETE' or not (new.status = 'active' and 'owner' = any(new.role_keys))) then
    perform pg_advisory_xact_lock(hashtextextended('core.owners:' || old.org_id::text, 0));
    if not exists (select 1 from core.memberships m
                    where m.org_id = old.org_id and m.id <> old.id and m.status = 'active' and 'owner' = any(m.role_keys)) then
      raise exception 'an organization must keep at least one active owner' using errcode = 'LG001';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger keep_an_owner before update or delete on core.memberships for each row execute function core.keep_an_owner();

-- 5. Sign-up: the signed-in person creates an organization and becomes its owner, in one step.
create function core.create_organization(p_name text, p_kind text, p_time_zone text, p_currency text, p_creation_key text)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := core.current_user_id();
  v_org uuid;
  v_plan text;
  v_cell text;
begin
  if v_user is null then raise exception 'sign in first' using errcode = 'LG010'; end if;
  if core.current_org_id() is not null then raise exception 'create organizations outside an organization' using errcode = 'LG010'; end if;
  if p_kind not in ('solo_operator', 'fleet_operator') then raise exception 'unsupported organization kind' using errcode = 'LG011'; end if;
  if length(btrim(p_name)) not between 2 and 120 then raise exception 'name' using errcode = 'LG011'; end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = p_time_zone) then raise exception 'time zone' using errcode = 'LG012'; end if;

  -- One sign-up at a time per person; a retried request returns what it created.
  perform pg_advisory_xact_lock(hashtextextended('core.signup:' || v_user::text, 0));
  select id into v_org from core.organizations where created_by = v_user and creation_key = p_creation_key;
  if found then return v_org; end if;
  if (select count(*) from core.organizations where created_by = v_user) >= 5 then
    raise exception 'organization limit reached' using errcode = 'LG013';
  end if;

  v_plan := case p_kind when 'solo_operator' then 'solo' else 'fleet' end;
  select key into v_cell from core.cells where is_default and is_active;
  if v_cell is null then raise exception 'no default cell' using errcode = 'LG014'; end if;

  v_org := core.uuid_v7();
  perform set_config('app.org_id', v_org::text, true);
  insert into core.organizations (id, kind, name, plan_id, cell_key, currency, time_zone, created_by, creation_key)
  values (v_org, p_kind, btrim(p_name), (select id from core.plans where key = v_plan), v_cell, upper(p_currency), p_time_zone, v_user, p_creation_key);
  insert into core.memberships (org_id, user_id, role_keys, status) values (v_org, v_user, array['owner'], 'active');
  perform core.emit('organization', v_org, 'organization.created', jsonb_build_object('orgId', v_org, 'kind', p_kind, 'planKey', v_plan));
  perform set_config('app.org_id', '', true);
  return v_org;
end $$;

-- 6. Invitations seen and answered by the invited person, matched on their own email address. The API
--    passes the address only when the identity provider has verified it; the function also requires it
--    to be the address on the person's own profile.
create function core.my_invitations(p_email text)
returns table (id uuid, org_id uuid, org_name text, role_keys text[], expires_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select i.id, i.org_id, o.name, i.role_keys, i.expires_at
    from core.invitations i
    join core.organizations o on o.id = i.org_id
    join core.users u on u.id = core.current_user_id() and lower(u.email) = lower(p_email)
   where i.status = 'pending' and i.expires_at > now() and i.email = lower(p_email) and o.status = 'active'
     and core.current_org_id() is null
   order by i.created_at, i.id
$$;

create function core.answer_invitation(p_invitation uuid, p_email text, p_accept boolean)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := core.current_user_id();
  inv core.invitations;
  v_roles text[];
begin
  if v_user is null or core.current_org_id() is not null then return null; end if;
  if not exists (select 1 from core.users u where u.id = v_user and lower(u.email) = lower(p_email)) then return null; end if;
  select * into inv from core.invitations where id = p_invitation for update;
  if not found or inv.email <> lower(p_email) then return null; end if;
  -- Answering again is safe: an accepted invitation returns its organization to the person who accepted it.
  if inv.status = 'accepted' and inv.accepted_by = v_user and p_accept then return inv.org_id; end if;
  if inv.status <> 'pending' or inv.expires_at <= now() then return null; end if;
  if not exists (select 1 from core.organizations o where o.id = inv.org_id and o.status = 'active') then return null; end if;

  perform set_config('app.org_id', inv.org_id::text, true);
  if p_accept then
    -- A current member keeps the roles they have; anyone else (new, removed, suspended) gets the invited roles.
    insert into core.memberships (org_id, user_id, role_keys, status) values (inv.org_id, v_user, inv.role_keys, 'active')
    on conflict (org_id, user_id) do update
      set role_keys = case when core.memberships.status = 'active' then core.memberships.role_keys else excluded.role_keys end,
          status = 'active'
    returning role_keys into v_roles;
    update core.invitations set status = 'accepted', accepted_by = v_user where id = inv.id;
    perform core.emit('member', v_user, 'member.joined', jsonb_build_object('userId', v_user, 'roleKeys', to_jsonb(v_roles), 'invitationId', inv.id));
  else
    update core.invitations set status = 'declined' where id = inv.id;
    perform core.emit('invitation', inv.id, 'invitation.declined', jsonb_build_object('invitationId', inv.id));
  end if;
  perform set_config('app.org_id', '', true);
  return inv.org_id;
end $$;

revoke all on function core.create_organization(text, text, text, text, text) from public;
revoke all on function core.my_invitations(text) from public;
revoke all on function core.answer_invitation(uuid, text, boolean) from public;
grant execute on function core.create_organization(text, text, text, text, text) to lugsy_app;
grant execute on function core.my_invitations(text) to lugsy_app;
grant execute on function core.answer_invitation(uuid, text, boolean) to lugsy_app;
