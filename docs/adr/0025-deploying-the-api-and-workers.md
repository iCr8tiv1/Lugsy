# 0025. Deploying the API and workers

- Status: accepted
- Date: 2026-12-12

## Context
LUGSY has two long-running programs, the API and the workers, and a Supabase Postgres database. They need
a host that builds from GitHub, runs containers, checks health, and keeps secrets out of the repository.
Rule 10 still holds: no orchestration platform until a scale trigger fires.

## Decision
- **Railway hosts the programs; Supabase hosts the database.** Each environment is its own Railway project
  paired with its own Supabase project, so staging can never reach production data. The services run in the
  US East region nearest the database.
- **One image per program, one file per image.** `pnpm build` bundles each app and every workspace module it
  uses into `dist/main.mjs` (esbuild, `tools/bundle.mjs`). The Dockerfiles (`apps/api/Dockerfile`,
  `apps/workers/Dockerfile`) build from the repository root and ship Node plus that file, running as the
  `node` user. No workspace or `node_modules` reaches production.
- **Health checks gate traffic.**
  - The API answers `GET /health` with the running release.
  - The workers serve `GET /health` on `PORT`: 200 while the relay keeps finishing passes, 503 once it
    hasn't for `HEALTH_MAX_RELAY_AGE_SECONDS`.
  - Both start only after the database login checks pass, so a deploy that can't reach the database never
    takes traffic.
- **Settings are validated at start-up, by environment.**
  - Local development (`development`, `test`) is relaxed.
  - Every deployment must encrypt its database connection, and one using the test payments provider must
    have its own webhook secret (the default is public in the source).
  - Production must also check the database certificate (`DATABASE_SSL_CA`) and use Stripe.
  - The images default to `NODE_ENV=production`, so a forgotten setting fails closed.
  - A bad configuration prints one line listing every problem and exits.
- **Connections are bounded.** Pools set an application name, connect and idle timeouts, and keep-alive.
  Statement, lock and idle-transaction limits stay on the login roles (0005: API 15 s / 5 s / 30 s;
  0009: workers 60 s / 5 s / 60 s). Postgres applies them at login, so they hold through any pooler, and
  the programs send no startup parameters a pooler might refuse. Migration 0025 repeated them and
  loosened the idle limits; 0026 restores them. An idle connection dropped by a database restart is logged instead
  of crashing the process.
- **Migrations run before code, from CI.** On `main`, after the tests pass, the *Migrate staging database*
  job runs the migration runner with a GitHub environment secret. Railway's *Wait for CI* holds the deploy
  until the workflow passes. The admin connection therefore never lives in the running services, which
  keep only their least-privileged logins. Runs on `main` are never cancelled midway. Until the secret is
  set, the job is skipped and migrations are applied by hand.
- **People set secrets.** Database passwords, webhook secrets and Stripe keys are entered in Railway and
  GitHub by a person. `docs/deploy.md` lists every variable.

## Consequences
- A merge to `main` deploys staging with no manual steps once the secrets exist. Production is a second
  Railway project and a second Supabase project, set up the same way.
- `pnpm build` is now part of the toolchain. The bundle is about 2 MB, starts in well under a second, and
  includes source maps (`--enable-source-maps`) for readable stack traces.
- Supabase's session pooler is IPv4 and keeps session semantics (the migration runner's advisory lock needs
  them). The transaction pooler can come later for the API if connection counts call for it, because
  tenancy settings are transaction-local.
- Metrics and traces still use the no-op OpenTelemetry API. Exporting them, alerting, and feature flags are
  the monitoring step.
