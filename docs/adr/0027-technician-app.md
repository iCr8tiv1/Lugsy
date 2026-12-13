# 0027. The technician app

- Status: accepted
- Date: 2026-12-14

## Context
Step 16 built the field API: progress, the checklist, photos and signatures, and GPS points, all safe to send
again (ADR 0026). Technicians now need the screens. The app must keep working with no signal, run on the
iPhones and Android phones crews already carry, and be easy to put in front of a first customer without app
store review. Rule 10 says build only what the current stage needs.

## Decision
- **A web app installed to the home screen (`apps/field`), not a native app yet.** React and Vite, with a
  web manifest and a service worker so it opens with no signal. It needs nothing from the stores, updates on
  the next open, and the same build runs on any phone. Native (React Native) is the move when a trigger
  fires: background GPS while the screen is off, barcode scanning beyond the camera input, or a customer
  asking for a store listing.
- **The offline logic lives in a shared package, `packages/field-client`,** so a native app later reuses it
  unchanged:
  - *The outbox.* Every write is queued first with its own Idempotency-Key, saved on the phone, and sent in
    order. No signal, rate limiting or a server error stops the queue and keeps the order; being signed out
    stops it until sign-in; any other refusal (a 409 or 422) moves that one action to a "not saved" list
    the technician sees, and the rest carry on. A photo is several calls (open an upload, send the file,
    confirm, record the step); its progress is saved after each, and an expired upload link is replaced by
    a fresh upload under a new key.
  - *The offline view.* Screens show the last server copy with the queue laid over it, so "Arrived" or a
    torque reading shows at once in a dead zone. After a sync the server copy agrees and the overlay adds
    nothing.
  - *GPS batching.* Points are thinned on the phone (one every 10 seconds, accuracy under 200 m) and sent
    in batches of up to 500, only while clocked in and on the way to a job.
- **The phone checks what it can before queuing:** "installed" with checklist steps left, and measures out
  of range, are refused on the phone with the reason, so they never turn into a failed action later. The
  server still decides.
- **What stays on the phone.** The outbox and photos waiting to upload are in IndexedDB, one database per
  signed-in user. Today's route, checklists and job sites are kept so the app opens offline; customer
  details are kept only for jobs on today's route and are replaced on every refresh. Signing out deletes
  the user's database, and warns first if work has not been sent. Photo view links are never stored.
- **Sign-in is behind an interface;** `src/auth/supabase.ts` is the only file that names the identity
  provider (rule 9). Bearer tokens only, no cookies.
- **The API answers browsers only from listed origins** (`CORS_ORIGINS`, exact https origins; plain http
  only for localhost). Nothing is allowed by default, and credentials mode is off.
- **Demo mode.** A pretend server in the page follows the same field rules (order, steps only on site,
  ranges, the checklist gate, one answer per key) and has a "No signal" switch. It lets anyone try the app
  without an account and is how previews are shared. It starts fresh on every load.
- **Brand.** Tokens come from the LUGSY prototype (navy #112842, blue #0750C6, background #F4F3EE, Inter
  and Montserrat, bundled so they work offline).

## Consequences
- The whole field flow works end to end with no signal; tests cover the outbox (order, lost answers,
  refusals, restarts, photos), the offline view, GPS batching, and the app's session against the demo
  server, including a full job done offline and sent once.
- Clock-in queued offline records the time the server receives it, not the tap. Acceptable for now; the
  clock-in endpoint can take a phone time like progress does if payroll needs it.
- Technicians cannot put a job on hold or mark it failed (those need `jobs.manage`). The app has no
  "report a problem" yet; it comes with customer messages and the office console.
- Live photo uploads from a browser need the storage bucket to accept cross-origin PUTs from the app's
  origin. This is set on the bucket, not in code; see `docs/deploy.md`.
- The JavaScript bundle is about 125 KB gzipped, mostly the shared contracts; the service worker caches it
  after the first open.
