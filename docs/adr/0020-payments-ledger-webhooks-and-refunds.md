# 0020. Payments: one charge per job, a balanced ledger, signed webhooks, refunds through a worker

- Status: accepted
- Date: 2026-12-11

## Context
Step 10 takes money for installed jobs. Money is where retries, crashes, duplicate deliveries and
out-of-order events become real losses, so every path must be safe to repeat, and the books must stay
balanced and append-only (`money.ledger_entries` is never edited).

## Decision
- **The processor sits behind `PaymentsProvider`** (`adapters/payments`): Stripe over its REST API, and
  a test provider that signs and shapes webhooks exactly like Stripe and never moves money. The API and
  the workers build the provider from the same settings (`PAYMENTS_PROVIDER`); the test provider refuses
  to start when `NODE_ENV=production`, and Stripe refuses to start without both keys.
- **Each organization charges on its own connected account** (Stripe Connect direct charges). For now
  the owner enters the account id (`PUT /v1/payments/account`); LUGSY checks with the provider that it
  exists and records whether it can take charges. Hosted onboarding comes later.
- **One live payment per job.** A payment starts only for an installed job. The database allows one
  pending, authorized or captured payment per job, and creation is serialized per job. Asking again
  returns the same payment and client secret; the provider call is idempotent on LUGSY's payment id.
  A failed card attempt does not end the payment: it stays pending with its failure code, so the
  customer tries another card on the same payment and two charges for one job cannot happen.
- **Webhooks are the only source of "paid".** `POST /webhooks/payments` (outside the public API) checks
  the signature with a five-minute replay window, takes the organization from metadata LUGSY attached,
  and acts inside that organization under row-level security. Every event id is recorded in the same
  transaction that acts on it, so a repeat is skipped. The event must match the payment's provider
  reference, connected account, amount and currency; otherwise nothing is booked and the result is
  logged for a person. An event for a payment or refund the database does not show yet is rolled back
  and answered 503 so the provider delivers it again.
- **Capture posts one balanced transaction**: provider clearing debited; tires, service, fees and sales
  tax credited from the job's lines (discounts debited). If the lines no longer add up to the charge,
  nothing is booked. The job then moves to paid as a system action (events without a signed-in user are
  recorded with actor `system`, migration 0016).
- **Refunds are requested, then sent by a worker.** `POST /v1/payments/{id}/refunds` records the request
  and emits `refund.requested`; requests still in flight count against what is left to refund. The
  `money.refunds` consumer sends it with the refund id as the provider's idempotency key, so a crash or
  redelivery never refunds twice. A temporary provider error retries with backoff; a refusal marks the
  refund failed. A refund posts its ledger entry once, when it first succeeds, whether the provider says
  so in its reply or later by webhook (matched by LUGSY's refund id, so an early webhook waits for the
  worker's commit). A provider reporting failure after the books show success is left for a person.
- **Permissions**: owners connect the account; owners, managers and technicians take payment
  (`money.capture`); owners and bookkeepers refund (`money.refund`); owners, managers and bookkeepers
  read the ledger (`money.read`).

## Consequences
Every money movement has a record before it happens and exactly one ledger entry after. The ledger
balances by construction and the database refuses an unbalanced transaction. Webhook results are traced
and counted (`lugsy.payments.webhooks` by kind and result) so mismatches and stuck retries can alert.

## Not yet, and what to watch
- Nothing has been run against live Stripe: that needs the owner's Stripe test keys and a webhook
  endpoint registered with Stripe for connected-account events.
- Provider fees and payouts are not recorded; clearing is not reconciled against payouts.
- No tips, deposits, partial payments, saved cards, disputes or cancelled payment intents.
- A refund that exhausts its retries is dead-lettered by the relay and stays `requested`, holding its
  amount; the dead-letter gauge and warning report it, and a person retries or cancels it.
- Stripe keeps idempotency keys for 24 hours; relay retries finish well inside that.

## Revisit when
Onboarding moves to hosted Connect flows, fees and payouts are reconciled, or partner companies collect
for jobs they perform (who is the merchant of record changes).
