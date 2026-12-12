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
apps/       api (Hono), workers, web, mobile — clients of modules via public.ts only
modules/    core booking catalog quote jobs dispatch supply money intel
            src/public.ts (only import surface) · src/domain · src/app · src/infra · migrations · test
engines/    quote dispatch fitment — pure logic
adapters/   payments maps fitment-data distributors queue ai messaging
packages/   contracts (Zod → OpenAPI, SDK, events) · db (migrations, SQL tests) · ui · config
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
pnpm db:test        # fresh database, all migrations, all SQL tests (needs DATABASE_URL with PostGIS)
```

## Definition of done (also in the PR template)

- Tests for every acceptance criterion
- Events for every state change, with schemas in contracts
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
