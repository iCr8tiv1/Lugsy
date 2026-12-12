# Runbook: the API's database login

The API connects as **`lugsy_api`**, created by migration 0005. It can log in but holds no privileges of
its own; every transaction switches to `lugsy_app`, where row-level security always applies. The API
refuses to serve requests if it is started with a superuser or RLS-bypassing login (such as `postgres`).

## Set or rotate the password (once per environment)
Run as the database owner (Supabase: SQL editor, or `psql` as `postgres`). Generate the password with a
password manager; never commit it.

```sql
alter role lugsy_api password '<new password>';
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

## Checks
- `select rolsuper, rolbypassrls, rolinherit from pg_roles where rolname = 'lugsy_api';` → `f, f, f`
- Session limits on the role: 15 s statements, 5 s lock waits, 30 s idle in transaction, 40 connections.
