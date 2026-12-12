-- On Supabase, every new sign-in identity (auth.users) gets a matching core.users row
-- with the same id. Elsewhere (local Postgres, CI) there is no auth schema and this is a no-op.
do $migration$
begin
  if exists (select 1 from pg_namespace where nspname = 'auth')
     and exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'auth' and c.relname = 'users') then

    create or replace function core.sync_auth_user() returns trigger
    language plpgsql security definer set search_path = core, public as $fn$
    begin
      insert into core.users (id, email, phone, display_name)
      values (new.id, new.email, new.phone,
              coalesce(new.raw_user_meta_data->>'display_name', nullif(split_part(coalesce(new.email, ''), '@', 1), ''), 'New user'))
      on conflict (id) do update set email = excluded.email, phone = excluded.phone;
      return new;
    end $fn$;

    drop trigger if exists lugsy_sync_auth_user on auth.users;
    create trigger lugsy_sync_auth_user
      after insert or update of email, phone on auth.users
      for each row execute function core.sync_auth_user();
  end if;
end
$migration$;
