# 0032. System audit: lifecycle lock, scale fixes, lighter apps, accessibility

- Status: accepted
- Date: 2026-12-13

## Context
After the pilot gate (ADR 0031), the whole system was audited:

- the ten rules, checked mechanically against a freshly migrated database and the code;
- scale: queries, indexes, paging and the workers;
- security, with Supabase's advisors, a dependency audit, and staging's logs and deployments;
- the three apps at phone, tablet and desktop widths, with an automated accessibility check (axe-core,
  WCAG 2.1 AA) on every screen.

### What held up
- Every business table has `org_id`, row-level security and tenant-safe foreign keys.
- Engines are pure, money is integer cents, and no business code names a provider.
- Every write needs an `Idempotency-Key`, and every list is capped.
- Privileged functions take the organization from the session.
- No dependency has a known vulnerability, and no API request failed with a 5xx.

### Gaps it found
These are fixed below.

## Decision
### Security
- **The job lifecycle is read-only to the app** (migration 0036). The first schema's blanket grant let
  the app write `jobs.statuses` and `jobs.transitions`: global tables with no row-level security. A
  bug or injection in one company's request could have changed the lifecycle for everyone, for example
  letting booked become paid without a payment.
- **Two SQL tests stop this coming back:**
  - the app can change no table that lacks row-level security;
  - the app cannot add a transition.
- **The hardening checks now include the `messages` schema.**

### Scale
- **The Assign panel answers in two queries for any team size.** Its availability check had asked twice
  per technician: about 1,000 round trips for a fleet of 500. It now reads every covering shift and
  every overlapping job at once (`assignedJobsOverlappingFor`). The rules are the same as
  `availability()`, and the existing tests pass unchanged.
- **"Is this technician busy?" reads active jobs only.** The partial index
  `(org_id, assigned_user_id, window_start)` covers active statuses, so the check stays small as
  history grows. The old index covered only the user.
- **On-hand stock is a running balance** (migration 0040). The `supply.on_hand` view summed a company's
  whole stock history on every read. It now reads `supply.stock_balances`:
  - a trigger updates the balance in the same transaction as each move;
  - the moves stay the append-only record;
  - the app cannot write a balance;
  - SQL tests check the balance always equals the sum of the moves;
  - the view keeps the same columns and the caller's row-level security.
- **Lists that grow forever page instead of cutting off silently at 200.** Supplier orders and job
  problems now take a keyset cursor (`limit`, `cursor`, `nextCursor`, default 100). The cursor helper
  moved to `@lugsy/core`, and jobs uses it too. The Tires screen counts open orders by status, so its
  tiles stay right however long the history; "All" pages back on demand.
- **Seven duplicate indexes are dropped** (migrations 0036–0038). Supabase's advisor flags the same
  seven: hand-written copies of the tenant-key indexes `core.apply_tenant_rules` already makes. Each
  one only slowed writes.
- **Indexes for newest-first paging** on orders and problems.
- **An online booking's customer gets its foreign key** (migration 0039), the one same-module
  reference that lacked one.

### Lighter apps
- **The contracts have a schema-free entry, `@lugsy/contracts/light`.** It holds the route table, the
  shared constants, the standard checklist and a light problem-details check. The SDK and the apps
  import values from it, so browsers no longer download every Zod schema to learn an operation's method
  and path.
- **The route table is generated with `openapi.json`** (`src/routes.gen.ts`). The schemas use the same
  constants, and a test fails if the table drifts from the endpoints or if the light module imports
  anything else.

| App (gzip) | Before | After |
|---|---|---|
| Booking and tracking site | 116 KB | 82 KB |
| Technician app | 133 KB | 94 KB |
| Console | 150 KB | 111 KB |

### Accessibility and phones
- **Landmarks.**
  - The console has `header`, `nav`, `main` and a "Skip to content" link.
  - The technician app's sign-in and job screens have `main` and `header`.
  - Panels are a `div` with role `dialog` (an `aside` may not take that role).
- **Wide tables can be scrolled by keyboard** (focusable, labelled regions).
- **Heading levels and table headers are fixed.** Settings cards and route stops no longer skip a
  heading level, and action columns have hidden header text.
- **Touch targets:**
  - checkboxes and radio buttons are 20 px and never squeezed;
  - small and link buttons are at least 32 px tall.
- **The console on a phone:**
  - one row of sideways-scrolling sections, with the open one kept in view;
  - the company name and sign-out sit beside the logo, so the header is half its old height;
  - tiles sit two across;
  - tables keep readable columns and scroll sideways.
- **The rerun finds no serious or critical issue.** It flags one moderate rule, `skip-link`, and that
  one is a false alarm: the checker reads the sections scrolled out of view in the phone nav as hidden
  skip links.

### Operations
- **Startup and configuration lines are logged at info level.** They go to standard output through
  `log.info` in `@lugsy/observability`. They used to go to standard error, which Railway shows as
  errors, so every deploy looked like a failure.

## Consequences
- **Migrations 0036–0040 apply on merge.** They add, drop and validate in place, and staging has no
  stock moves, so the balance backfill is empty.
- **Stage triggers noted, not built (rule 10):**
  - **Rate limits:** they live in memory. They need shared storage once the API runs more than one
    replica.
  - **Index changes:** migrations run in a transaction, so index builds lock the table. At large table
    sizes they need a non-transactional migration mode, so indexes can be built `concurrently`.
  - **Row-level security:** Supabase's advisor suggests merging the tenant and partner read policies on
    customers, locations and vehicles into one. The cost doesn't matter at today's scale. Measure it
    before changing the policies.
  - **Who can take a job:** the Assign panel considers the whole team. At regional scale it should first
    narrow to the technicians near the job.
