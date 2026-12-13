# LUGSY — instructions for anyone writing code here, human or AI

LUGSY is a mobile tire sales and installation platform: an Uber-style marketplace and a full operating
system for mobile tire companies, from a one-person shop to an enterprise. The architecture spec is the
source of truth: "LUGSY System Architecture". Decisions are recorded in `docs/adr/`.

## The ten rules (CI enforces most of them)

1. **Everyone is an organization.** A solo tech is an org of one. No special cases for LUGSY's own fleet.
2. **Every business row has `org_id`.** Foreign keys include it: `(org_id, customer_id)`. Global reference
   data (the tire catalog) is the only exception and is read-only.
3. **Modules own their data.** One Postgres schema per module. Never read another module's tables. Call its
   `src/public.ts` or react to its events.
4. **State changes are events.** Use `core.emit()` in the same transaction. Job status changes only through
   `jobs.transition()`.
5. **Rules are data.** Prices, labor times, zones, plans and features live in versioned config, never in code.
6. **Engines are pure.** No database, network, `Date.now()`, `new Date()` or `Math.random()` in `engines/`.
   Pass time and randomness in. Every engine change keeps its regression set green.
7. **Every write is retry-safe.** Mutating endpoints require `Idempotency-Key`; updates check `version`.
8. **IDs and money are scale-proof.** UUIDv7 ids. Money is integer cents plus currency (`amountCents`), never
   floats or dollars. Timestamps are UTC (`timestamptz`).
9. **Providers sit behind adapters.** Business code never names Stripe, Mapbox, a distributor or an AI vendor.
10. **Build only what the current stage needs.** No microservices, Kafka or Kubernetes until a trigger in the
    scale path fires.

## Layout

```
apps/       api (Hono), workers, field (technician app), web (tracking and booking site), console (office) — clients of modules via public.ts only
modules/    core booking catalog quote jobs dispatch supply money messages intel
            src/public.ts (only import surface) · src/domain · src/app · src/infra · migrations · test
engines/    quote dispatch fitment — pure logic
adapters/   identity payments distributors storage messaging maps (now) · fitment-data queue ai (later)
packages/   contracts (Zod → OpenAPI, events) · sdk · db (migrations, SQL tests) · observability · field-client · config
docs/adr/   one file per decision
```

## Before you write code

- Work from a ticket with acceptance criteria. One ticket, one PR.
- If the API or an event changes, change `packages/contracts` first.
- If you would break a locked decision, stop and write an ADR instead.

## Commands

```
pnpm install
pnpm check          # typecheck, lint, boundaries, boundary self-test, unit tests
pnpm db:test        # fresh database, all migrations, SQL tests, every package's test:db suite (needs DATABASE_URL with PostGIS)
pnpm contracts:generate   # after changing an endpoint; commit openapi.json
pnpm build          # bundle apps/api and apps/workers into dist/main.mjs (what the images run)
```

## Deploying

Railway runs `apps/api` and `apps/workers` from their Dockerfiles; Supabase hosts Postgres. Settings,
logins, migrations and checks are in `docs/deploy.md` (ADR 0025). Secrets are set in Railway and GitHub by a
person, never in code.

## Writing an endpoint

Define it in `packages/contracts` (permission, plan feature, side effects, schemas), run
`pnpm contracts:generate`, then register it in `apps/api` with `route(endpoint, handler)`. Browser code
imports values only from `@lugsy/contracts/light` (types from `@lugsy/contracts` are fine), so phones
never download the schemas (ADR 0032). A list that grows over time pages with a keyset cursor
(`encodeCursor`/`decodeCursor` from `@lugsy/core`). The router has already checked sign-in, organization, permission,
plan feature, rate limits and idempotency before the handler runs. Org handlers use `ctx.org()` for the
principal and the request's transaction; throw `ApiError` for expected failures. Tests use
`@lugsy/core/testing` (in-memory tenancy that passes the same contract suite as Postgres).

## Writing a screen

Style with `@lugsy/design` tokens (`var(--surface)`, `var(--blue)`, …), never raw colour values, so every
screen works in light and dark (ADR 0034). Use a skeleton, not a spinner, where the layout is known. A console
screen is addressable by hash (`#jobs/<id>`) and its main actions belong in the command bar.

## Reacting to events

Write a consumer with `defineConsumer` (apps/workers), list it in `apps/workers/src/consumers.ts`, and do
database work through `ctx.tx` so it commits with the delivery record. Delivery is at least once and only
roughly ordered; effects outside the database must be idempotent on the event id (ADR 0016).

## Definition of done (also in the PR template)

- Tests for every acceptance criterion
- Events for every state change, with schemas in contracts and no personal data in payloads (ADR 0014)
- New personal data: covered by customer erasure in the same PR (ADR 0014)
- Permission and plan feature declared on every endpoint
- New tables: `org_id`, tenant-safe FKs, RLS policy, tenancy test
- Migrations: forward-only, expand → migrate → contract
- Unfinished user-facing work behind a feature flag
- Trace span and key metric on new code paths

## Never

- Commit secrets or `.env` files
- Disable row-level security, or connect the app as a superuser
- Edit or delete rows in `core.event_log`, `money.ledger_entries` or `supply.stock_moves`
- Edit a published `catalog.rule_versions` row — publish a new version
- Store card numbers — the payment provider's own forms collect them
