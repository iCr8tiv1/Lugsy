# 0029. Feature flags, monitoring, the office console, the booking site and Intelligence v0

- Status: accepted
- Date: 2026-12-12

## Context
Step 18 puts three new user-facing surfaces in front of people: an office console, a customer booking
website and suggestions for the office. Unfinished user-facing work must sit behind a flag (definition of
done), so flags are needed first. Once more people use the system, a quiet failure costs bookings, so the
API and workers need traces and metrics that leave the process, and a readiness check that tests what the
API depends on. The architecture plans for AI suggestions with a human decision (`intel.suggestions`, unused
until now), but we should not add a model vendor before simple rules have shown what the office acts on.

## Decision
### Feature flags
- `core.feature_flags` holds one row per flag: on for everyone, an allow list, a deny list, or a rollout
  percentage. The rollout uses a stable bucket (the first 32 bits of `md5(flag:org)` modulo 100), so a
  company keeps its answer as the share grows. A deny-list entry beats everything else. Every change is
  copied to `core.feature_flag_changes` by a trigger.
- The app login cannot read or change flags. Two security-definer functions answer questions:
  `core.flags_for_org` (the current organization, or one the user belongs to) and `core.orgs_with_flag`
  (the workers' role only: which active organizations have a flag on).
- Flags are known in `packages/contracts` (`FLAGS`). An endpoint may declare `flag`, and the router then
  refuses with `403 flag.off` after the permission and plan checks. `GET /v1/me` lists each organization's
  flags, and `GET /v1/me/access` gives the selected organization's roles, permissions, plan features and
  flags, for any member (permission level `member`).
- Flags are changed by a person with database access, recorded in the change log. There is no screen for
  them yet; the steps are in `docs/deploy.md`.
- First flags: `console`, `booking_site`, `intel_suggestions`. All are off by default.

### Monitoring
- `packages/observability` starts OpenTelemetry in the API and workers (`instrument.ts` is imported
  first) when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Traces and metrics go to any OTLP backend. Staging
  samples every trace and production 20% by default (`OTEL_TRACES_SAMPLER_ARG`). Telemetry is flushed on
  shutdown. Without an endpoint nothing is sent and nothing changes.
- `/health` stays a liveness check (the process answers). `/health/ready` checks the database and storage
  within 3 seconds and answers 503 with the failing check otherwise. Uptime monitors watch both.

### The office console (`apps/console`)
- A separate web app for owners and dispatchers. It has these screens:
  - Today's board: what needs a decision, the routes, and stop positions.
  - Jobs, with a job panel: assign from candidates, reschedule, transitions with reasons, and the
    messages sent.
  - Customers, Team and invitations, Vans and shifts.
  - Service Studio, for prices and the checklist.
- It uses only public endpoints; each screen shows if the user holds its permission. It needs the
  `console` flag.
- `GET /v1/technicians` lists everyone who can do field work, for people who view dispatch.
- The demo mode runs a pretend company in the page. Its answers are checked against the contracts in
  tests, so it cannot drift from the API.

### The booking site (`apps/web`, `/<slug>`)
- Customers book in six steps:
  1. Vehicle and tire size (typed any common way).
  2. Priced tires.
  3. Address.
  4. A time window.
  5. Details, with the "Text me updates" consent (off unless ticked).
  6. A card, saved, not charged.
- The window is held while the customer saves the card, with a countdown. A reload during the card step
  resumes the booking, and a retried request reuses its Idempotency-Key.
- `BookingSite.website` says whether the `booking_site` flag is on. The API's booking flow works either
  way; only the website is gated.
- Addresses go through a `Geocoder` adapter (`adapters/maps`).
  - `GET /v1/public/booking/{slug}/geocode` answers with the point and whether the company serves it.
  - Development and staging use a test geocoder. It gives each address a stable made-up point near a
    centre (`MAPS_TEST_CENTER`) and never claims an address exists.
  - Production refuses the test geocoder, so address lookup is off there until a real provider is added
    with routing.
- Card details never reach LUGSY. The payment provider's own form collects them.
  - On staging, the test provider has no form: a button saves a pretend card through
    `POST .../bookings/{id}/test-card`. That endpoint asks for no card details, works only with the test
    provider, and refuses a secret that is not this booking's.
  - The Stripe card form is added before production. Until then, a site on a real provider tells the
    customer that card payments are not set up.

### Intelligence v0 (`modules/intel`)
- Rules, not a model. Suggestions are stored in `intel.suggestions` with `model = 'rules'` and
  `model_version = 'intel-rules-1'`, their inputs and their output. They hold no personal data.
- **Late risk.** The rules walk each technician's route on today's board from now. Each stop starts no
  earlier than its window and after the previous stop plus the planned drive, and lasts as long as the
  plan says. A job on the way uses the van's live arrival estimate. A job whose arrival falls more than
  10 minutes after its window gets a suggestion.
- **Reorder.** Only stock the company keeps counts. Tires bought for a job neither use stock when fitted
  nor count as free while they wait. If free stock plus stock on order lasts less than 7 days at the last
  28 days' rate, the suggestion is to order up to 21 days of stock, in pairs.
- The thresholds are settings with defaults in the rules, not constants inside them. They move into
  versioned config when companies need their own values.
- **Lifecycle.**
  - There is at most one open suggestion per subject.
  - A changed finding refreshes it (5 minutes or more of change for lateness). A finding that went away
    expires it.
  - A person accepts or rejects each suggestion, with an optional reason, and the decision keeps the
    subject quiet: a job for the rest of the day, a tire for a week.
  - Accepting records the decision; the person then acts as usual (the console opens the job). Nothing
    is applied automatically.
  - Every change emits a `suggestion.*` event.
- The workers' deadlines loop runs the rules every few minutes for each organization with the flag on;
  one organization's failure does not stop the others. `POST /v1/intel/suggestions/refresh` runs them on
  request.
- The endpoints need `intel.read` and the `intel_suggestions` flag. Owners and dispatchers hold
  `intel.read`; technicians do not.

## Consequences
- New user-facing work ships dark and is turned on per company, a share at a time, with a record of who
  had what when.
- A model can add suggestion kinds later behind an adapter, recorded with its own `model` and
  `model_version`, without changing the endpoints or the console. The accept and reject record is ready
  to measure it against the rules.
- Before the booking site goes live on production: add the Stripe card form, and a real geocoder behind
  `adapters/maps`.
- The rules use the plan's drive times, not live traffic. Live routing comes with the maps provider.
