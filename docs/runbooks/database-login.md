# Runbook: database logins for the API and the workers

The API connects as **`lugsy_api`**, created by migration 0005. It can log in but holds no privileges of
its own; every transaction switches to `lugsy_app`, where row-level security always applies. The API
refuses to serve requests if it is started with a superuser or RLS-bypassing login (such as `postgres`).

The background workers connect as **`lugsy_workers`** (migration 0009), the same way: no privileges of
its own, switching per transaction to `lugsy_system` (outbox, event log, delivery records, expired
idempotency keys only) or to `lugsy_app` inside one organization for a consumer's work. Repeat the steps
below for it with its own password.

## Set or rotate the password (once per environment, per login)
Run as the database owner (Supabase: SQL editor, or `psql` as `postgres`). Generate the password with a
password manager; never commit it.

```sql
alter role lugsy_api password '<new password>';
alter role lugsy_workers password '<another new password>';
```

Then set the API's `DATABASE_URL`:

- Local or direct connection: `postgres://lugsy_api:<password>@<host>:5432/postgres`
- Supabase transaction pooler: `postgres://lugsy_api.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres`

Rotate by setting a new password, updating `DATABASE_URL` in the host's secret store, and restarting.

## Sign-in settings (Supabase Auth)
- `AUTH_ISSUER=https://<project-ref>.supabase.co/auth/v1`
- `AUTH_AUDIENCE=authenticated`
- `AUTH_JWKS_URL=https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json` (projects using
  asymmetric signing keys), or `AUTH_JWT_SECRET` for projects still on the legacy shared secret.

The workers use the same URL forms with `lugsy_workers`. Use a direct or session connection for them
if you add LISTEN-based wake-ups later; the transaction pooler is fine for polling.

## Checks
- `select rolname, rolsuper, rolbypassrls, rolinherit from pg_roles where rolname in ('lugsy_api', 'lugsy_workers');`
  → `f, f, f` for both
- Session limits: `lugsy_api` 15 s statements, 40 connections; `lugsy_workers` 60 s statements, 10 connections.

## Dead letters
Events that failed every retry sit in `core.outbox_dead` with the failing consumers and last error.
After fixing the cause, replay one by re-inserting its outbox row:

```sql
insert into core.outbox (event_id, occurred_at, topic)
select event_id, occurred_at, topic from core.outbox_dead where event_id = '<id>';
delete from core.outbox_dead where event_id = '<id>';
```
