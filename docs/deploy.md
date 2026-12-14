# Deploying LUGSY

LUGSY runs as two programs built from this repository (ADR 0025):

| Service   | What it does                                              | Image                   | Public address | Health check                    |
| --------- | --------------------------------------------------------- | ----------------------- | -------------- | ------------------------------- |
| `api`     | The HTTP API every client uses                            | `apps/api/Dockerfile`     | yes            | `GET /health`                   |
| `workers` | Event relay, consumers, sweeps, scheduled route planning  | `apps/workers/Dockerfile` | no             | `GET /health` on `$PORT` (503 when the relay stalls) |

Both are built from the repository root. Each image is Node plus one bundled file (`pnpm build`
writes `apps/<app>/dist/main.mjs`) and runs as the unprivileged `node` user. Railway passes the commit as
a build argument, so `/health` and the start-up log show which build is running.

Each environment (staging now, production later) is its own Railway project and its own Supabase project.
Nothing is shared between them.

## Order of a deploy

1. A pull request merges to `main`.
2. CI runs the checks and the fresh-database tests, then **Migrate staging database** applies pending
   migrations. Without the `STAGING_MIGRATION_DATABASE_URL` secret it cannot: a push that adds
   migrations then **fails** that job, so staging does not deploy code onto an old schema; a push
   without migrations passes with a warning (ADR 0033).
3. Railway, set to **Wait for CI**, builds and deploys both services once the workflow passes.
4. Railway sends traffic to the new `api` only after `/health` answers; the old one drains.

Migrations are expand → migrate → contract, so the code still running keeps working while the schema
moves ahead of it.

## Database logins

The migrations create two login roles with no password: `lugsy_api` and `lugsy_workers`. They hold no
privileges of their own and run under row-level security, and each program refuses to start as a
superuser or as a role that bypasses it. Give each a long random password in the Supabase SQL editor
(run as `postgres`):

```sql
alter role lugsy_api password '<a long random password>';
alter role lugsy_workers password '<a different long random password>';
```

Connect through Supabase's **session pooler** (port 5432, reachable over IPv4). From the project's
**Connect** dialog copy the "Session pooler" string, then swap in the role and password. The user name
keeps the project ref after a dot:

```
postgresql://lugsy_api.<project-ref>:<password>@<pooler-host>:5432/postgres?sslmode=no-verify
```

Percent-encode any `@ : / ? #` in a password.

**Or connect directly** to `db.<project-ref>.supabase.co:5432` with the plain role name (`lugsy_api`). Turn on
outbound IPv6 for the Railway service, since Supabase's direct address is IPv6-only. Staging does this. Keep the
password out of the URL in `PGPASSWORD`, which the driver reads; spaces and line breaks around it are trimmed.

```
DATABASE_URL=postgresql://lugsy_api@db.<project-ref>.supabase.co:5432/postgres?sslmode=no-verify
PGPASSWORD=${{shared.LUGSY_DB_PASSWORD}}
```

Staging uses one password, `LUGSY_DB_PASSWORD`, for both logins: a person enters it once in Railway and
once in this statement (which trims it the same way). Production gives each login its own password.

```sql
do $$ declare p text := btrim('<the same password>', E' \t\r\n'); begin
  execute format('alter role lugsy_api password %L', p);
  execute format('alter role lugsy_workers password %L', p);
end $$;
```

A deployment with no password stops at start-up instead of connecting. Repeated failed logins get the host
blocked under Supabase's Network Bans, which a person then has to clear in Database settings.

Each login carries its own limits (migrations 0005 and 0009), so they hold through any pooler. For
`lugsy_api`, a statement stops after 15 s, a lock wait after 5 s, and an idle open transaction after 30 s.
For `lugsy_workers` the limits are 60 s, 5 s and 60 s.

### TLS

Outside local development every connection must be encrypted, and the program will not start otherwise.

- **Staging** may use `sslmode=no-verify`: the connection is encrypted, but the server's certificate
  isn't checked.
- **Production** must check the certificate. Download the project's CA from Supabase (Database settings →
  SSL configuration), put the PEM in `DATABASE_SSL_CA` (literal `\n` escapes are fine), and drop `sslmode`
  from the URL. With a CA set, the URL's own TLS settings are ignored.

## Settings

Values marked *secret* are set by a person in Railway, never in code or chat. The rest are set when the
project is set up.

### Shared (Railway shared variables, referenced by both services)

| Variable                       | Value                                                | Notes                                                       |
| ------------------------------ | ---------------------------------------------------- | ----------------------------------------------------------- |
| `TEST_PAYMENTS_WEBHOOK_SECRET` | *secret*, 32+ random characters                      | Staging only (test payments). The built-in default is refused on any deployment |
| `DATABASE_SSL_CA`              | the Supabase CA PEM                                  | Optional in staging, required in production                 |
| `STORAGE_PROVIDER`             | `s3`                                                 | Job photos and signatures (ADR 0026). `memory` is refused on a deployment |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | set on each service as references to the bucket, e.g. `${{media.ENDPOINT}}` | Any S3-compatible bucket; staging uses a Railway bucket, so nobody copies its keys |
| `S3_FORCE_PATH_STYLE`          | `false` for a Railway bucket (host-style addresses)  | Defaults to `true` (bucket in the path), which most other providers need |

Each service references the bucket directly (`S3_ENDPOINT=${{media.ENDPOINT}}` and so on): Railway does not
resolve a reference to a shared variable that is itself a reference, so those arrive empty. At start-up each
service checks storage and logs `[storage] s3 storage reachable` or the reason it failed.

### `api`

| Variable           | Staging value                                                          |
| ------------------ | ---------------------------------------------------------------------- |
| `DATABASE_URL`     | *secret*: session-pooler URL for `lugsy_api`                           |
| `NODE_ENV`         | `staging`                                                              |
| `AUTH_ISSUER`      | `https://<project-ref>.supabase.co/auth/v1`                            |
| `AUTH_JWKS_URL`    | `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json`      |
| `TRUST_PROXY`      | `true` (Railway's edge sets `X-Forwarded-For`)                         |
| `PAYMENTS_PROVIDER`| `test` in staging; `stripe` with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (*secret*) and `STRIPE_PUBLISHABLE_KEY` (public, for the booking site's card form; same mode as the secret key) in production |

| `CORS_ORIGINS`     | the web apps' addresses: technician app, tracking and booking site, console (comma-separated, exact https origins). Empty: no browser app can call the API |
| `MAPS_PROVIDER`    | `geocodio` with `GEOCODIO_API_KEY` (*secret*) for real address lookup (ADR 0030). Unset: `test` outside production (made-up points), `off` in production |
| `MAPS_TEST_CENTER` | optional `lat,lng` the test geocoder spreads addresses around (default Tampa) |
| `RATE_LIMIT_GEOCODES_PER_MINUTE` | address lookups per visitor per minute on the booking page (20). Each lookup past Geocodio's free 2,500 a day is billed |

`PORT` is set by Railway. Optional tuning: `DB_POOL_MAX` (10) and the `RATE_LIMIT_*` settings in `apps/api/src/config.ts`.

### `workers`

| Variable            | Staging value                                         |
| ------------------- | ----------------------------------------------------- |
| `DATABASE_URL`      | *secret*: session-pooler URL for `lugsy_workers`      |
| `NODE_ENV`          | `staging`                                             |
| `PAYMENTS_PROVIDER` | same as the API (refunds go to the processor that took the payment) |

| `TRACK_URL_TEMPLATE` | the tracking page with `{token}`, e.g. `https://<web-domain>/#{token}` (ADR 0028). Must be public https on a deployment |
| `STAFF_APP_URL`     | the technician app's address, where invited staff accept |
| `MESSAGING_EMAIL_PROVIDER` | `test` in staging (records, sends nothing) until a LUGSY domain is verified with Resend; then `resend` with `RESEND_API_KEY` (*secret*) and `MESSAGING_EMAIL_FROM` (e.g. `notify@<domain>`). Production refuses `test` |
| `MESSAGING_SMS_PROVIDER` | `test` in staging, `off` in production until a real SMS provider is added |
| `FITMENT_PROVIDER` | the vehicle and tire catalog (ADR 0035). Unset: `sample` in staging, `none` in production; production refuses `sample`. The sync runs at start and every `CATALOG_SYNC_HOURS` (24) |

`PORT` is set by Railway and turns on the health server. Optional tuning: `DB_POOL_MAX` (5),
`PING_RETENTION_DAYS` (30, how long technicians' GPS trail is kept), `HEALTH_MAX_RELAY_AGE_SECONDS` (120), and the loop intervals in
`apps/workers/src/config.ts`.

The images set `NODE_ENV=production` by default, the strictest mode, so a service that forgets to set it
gets production's rules (Stripe and a checked certificate) and refuses to start rather than running loose.

### Monitoring (both services, ADR 0029)

| Variable | Value |
| -------- | ----- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | the OTLP/HTTP address of any tracing and metrics backend. Unset: telemetry is off |
| `OTEL_EXPORTER_OTLP_HEADERS`  | *secret* if the backend needs a key, e.g. `authorization=Bearer …` |
| `OTEL_TRACES_SAMPLER_ARG`     | share of traces kept; defaults to 1 on staging, 0.2 in production |

Uptime monitors: `GET /health` (the process answers) and `GET /health/ready` (database and storage work;
503 names the failing check) on the API, and `/health` on the workers and each web app.

### Feature flags (ADR 0029)

Flags live in `core.feature_flags`; every change is logged in `core.feature_flag_changes`. Change them with
the `postgres` login (the SQL editor), never the app's:

```sql
-- One company:
update core.feature_flags set allow_orgs = array_append(allow_orgs, '<org id>') where key = 'console';
-- A share of companies (the same ones stay in as it grows):
update core.feature_flags set rollout_percent = 10 where key = 'booking_site';
-- Everyone, or switch one company off whatever else says:
update core.feature_flags set enabled = true where key = 'intel_suggestions';
update core.feature_flags set deny_orgs = array_append(deny_orgs, '<org id>') where key = 'intel_suggestions';
```

Flags: `console` (the office console), `booking_site` (the booking website; the booking API works
regardless), `intel_suggestions` (suggestions on Today's board and their endpoints),
`catalog_vehicle_search` (the booking site looks tires up by vehicle; also needs catalog prices in the
company's published price list, set under Prices → Vehicle catalog), `catalog_wheels` (wheels and packages
in the vehicle catalog; leave off until wheel orders run through jobs and supply, ADR 0035).

### Web apps: technician app (`apps/field`, ADR 0027), tracking page and booking site (`apps/web`, ADR 0028, 0029), console (`apps/console`, ADR 0029)

Each has a Dockerfile that builds the app and serves it with Caddy (`tools/static/Caddyfile`: security
headers, long caching for hashed files, `/health`). On Railway, add a service per app from the repo with
its Dockerfile path, set the `VITE_*` values below as service variables (Railway passes them as build
arguments), and generate a domain. Then:

- add both domains to the API's `CORS_ORIGINS`;
- set the workers' `TRACK_URL_TEMPLATE` to `https://<web-domain>/#{token}` and `STAFF_APP_URL` to the
  technician app's domain;
- in Supabase → Authentication → URL configuration, set the Site URL to the technician app's domain, so
  the confirmation email for a new account opens it.

The tracking page and booking site (`apps/web`) need only `VITE_LUGSY_API_URL`. A company's booking site is
`https://<web-domain>/<booking page slug>`; it shows the form when the company has the `booking_site` flag.

The booking site and the technician app embed the payment provider's own card form: the booking site saves
a card (ADR 0030) and the technician takes payment on site (ADR 0031). Their images allow Stripe's script and
frame hosts in the Content Security Policy (`CSP_SCRIPT_EXTRA`, `CSP_FRAME_EXTRA`). The console does not.

The console (`apps/console/Dockerfile`) needs the same three `VITE_*` values as the technician app. Add its
domain to the API's `CORS_ORIGINS`, and to Supabase's redirect URLs. It also takes an optional
`VITE_LUGSY_BOOKING_URL`, the booking site's address (e.g. `https://track-production-2b6ee580.up.railway.app`).
With it, Settings shows each company the full link to its booking page.

**Payment after install (ADR 0031).** The workers charge a card saved at booking as soon as a job is
installed (`money.charge_saved_card`), so the workers must use the same payment provider and secret key as
the API. With the test provider (staging), payments are finished with the "Pay with test card" button in
the technician app or the console (`POST /v1/jobs/{jobId}/payments/test-complete`), which is refused unless
the test provider is running.

A static web app: `pnpm --filter @lugsy/field build` writes `apps/field/dist`. It is told where things are at
build time; none of these are secret:

| Variable                          | Value                                             |
| --------------------------------- | ------------------------------------------------- |
| `VITE_LUGSY_API_URL`              | the API's address, e.g. `https://api-production-0d51612c.up.railway.app` |
| `VITE_LUGSY_AUTH_URL`             | `https://<project-ref>.supabase.co`               |
| `VITE_LUGSY_AUTH_PUBLISHABLE_KEY` | the Supabase project's publishable key            |

Without them the build is demo-only. Wherever it is hosted, add its origin to the API's `CORS_ORIGINS`, and
allow `PUT` from that origin on the media bucket (with the `content-type` header) so phones can upload photos
to their signed links. Serve it over https: phones only install and cache apps from secure addresses.

## Migrations

**Automatic** (recommended): in GitHub → Settings → Environments → `staging`, add the secret
`STAGING_MIGRATION_DATABASE_URL`. Use the session-pooler URL for the `postgres` role, since GitHub's
runners have no IPv6. To check the certificate, also add the variable `STAGING_DATABASE_SSL_CA`. The
runner holds a session advisory lock, so it can't use the transaction pooler (port 6543).

Getting the URL: in Supabase, open the project's **Connect** dialog, choose **Session pooler**, copy the
URI and put the database password in place of `[YOUR-PASSWORD]`. The secret is stored by GitHub and never
shown again; nothing else needs it.

**By hand**: run `DATABASE_URL=<postgres URL> pnpm db:migrate`, or apply a file through the Supabase SQL
editor and record its name and sha256 in `public.lugsy_migrations`. The runner checks recorded checksums,
so either way stays consistent. A failed **Migrate staging database** job still needs re-running after the
secret is set, so that the push deploys.

## Checking a deploy

- `GET https://<api-domain>/health` → `{"status":"ok","release":"<commit>"}`
- The workers' log shows `LUGSY workers running (staging, release <commit>) ... health on :<port>`.
- A start-up that fails prints one line listing every bad setting, then exits. Fix the variable and Railway
  redeploys.

## Local development

```
cp .env.example .env
pnpm build                                # bundles apps/api and apps/workers
DATABASE_URL=... pnpm --filter @lugsy/api start
```
