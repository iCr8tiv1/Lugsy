# LUGSY

Mobile tire sales and installation, dispatched like Uber, run on one operating system that scales from a
one-person shop to an enterprise network.

- **Architecture:** see the "LUGSY System Architecture" spec and `docs/adr/`
- **Rules for contributors and AI assistants:** `CLAUDE.md`

## Quick start

```bash
nvm use            # Node 22
corepack enable    # pnpm 10
pnpm install
pnpm check         # types, lint, module boundaries, boundary self-test, unit tests
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm db:test
```

For the database tests, run Postgres with PostGIS locally, for example:

```bash
docker run -d --name lugsy-pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgis/postgis:16-3.4
```

## What's here (PR 01: foundation)

| Path | Contents |
| --- | --- |
| `apps/api` | Hono API service: `/health`, `/v1/meta`, RFC 9457 errors |
| `apps/workers` | Queue adapter interface and idempotent consumer wrapper |
| `modules/core` | Organizations, plan entitlements, per-transaction tenant context |
| `engines/quote` | Pure, deterministic quote engine with a regression set |
| `packages/contracts` | Zod schemas: money, problem details, event envelope, job status |
| `packages/db` | Schema v1 migration and 21 SQL tenancy and integrity tests |
| `.dependency-cruiser.cjs` | Module boundary rules, with a self-test that proves they catch violations |
| `.github/` | CI (checks, database, security), PR template with definition of done |
| `docs/adr/` | Twelve accepted architecture decisions and a template |

Next: PR 02 (database project and migration runner per module), then PRs 03–08. See the build plan in the
architecture spec.
