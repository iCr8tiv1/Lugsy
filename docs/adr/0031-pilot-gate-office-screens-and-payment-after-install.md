# 0031. The pilot gate: office screens for every step, and payment after install

- Status: accepted
- Date: 2026-12-13

## Context
The architecture's gate for the pilot is "one pilot van completes paid jobs end to end with no manual
workaround". The API could do every step, but several steps had no screen, so someone would have had to
call the API by hand:

- ordering, receiving and loading tires;
- resolving a job's problems;
- company, booking site, route planning and payment account settings;
- the tires a company sells;
- booking a job for a customer who phones in.

Worse, **nothing charged a job after install.** A card saved at booking (ADR 0030) was never charged.
The technician app never asked for payment and said "Payment is handled by the office", but the office
had no way to do it either. The technician also could not clock out.

## Decision
### Office screens (console)
- **Tires.** Tiles for orders to confirm, to receive and late, and tires in stock. An order is confirmed
  with the distributor's reference, promised date and unit costs, received by count or barcode scan, or
  cancelled. Stock is listed by location, and tires are loaded from the hub to a van. Distributor
  accounts and stock locations are added here.
- **A job's problems.** These now appear on the job panel and can be resolved or dismissed
  (`jobs.manage`).
- **Settings** (`org.manage`): company name and time zone; the booking site (slug, windows, lead time,
  hold); route planning, shown in mph and stored in km/h; and the payment account.
- **Tires you sell**, on the Prices screen. Sizes are checked with the contracts' `TireSize`, as the
  catalog does.
- **Phone booking.** The steps are: find or add the customer, pick or add the vehicle, pick tires from
  what the company sells (or another tire with a price), pick or add the address, pick a day and window,
  then price and book. The address typed in the office has no map point. The API now looks it up with
  the same geocoder as the booking site (`addLocation` takes lat and lng as optional, both or neither).
  It answers `422 address.not_found`, or `503 maps.unavailable` when lookup is off.

### Payment after install
- **A card saved at booking is charged automatically.** The workers' `money.charge_saved_card` consumer
  reacts to `job.status_changed` to `installed`. It calls `createPayment` with
  `savedCardOnly: true`, which starts nothing when there is no saved card.
- **That charge can never happen twice.** The new payment's id is the event's id, so a redelivery, or a
  retry after a crash between the provider call and the commit, reuses the provider's idempotency key
  (`lugsy_payment_<id>_saved`) instead of making a new charge (ADR 0016). The existing rules still hold:
  one live payment per job (a unique index), and a lock on the job while a payment starts. So the
  technician opening payment at the same moment gets the same payment.
- **Refusals.** A permanent refusal from the provider (a 4xx) is logged, not retried: no money moved,
  and the technician collects on site. A temporary failure is thrown, so the relay retries it with
  backoff.
- **A decline leaves the payment open**, as before (the payment stays pending with a failure code).
  The customer then pays on the same provider payment with another card.
- **The technician takes payment on site.** Once "Job complete" has reached the server, the job screen
  shows a Payment card:
  - with a saved card it shows the charge going through, then "Paid";
  - otherwise, or after a decline, "Take payment" opens the provider's own form for the customer to fill
    in. The form uses `mountCardForm` with `purpose: 'pay'`, which confirms the PaymentIntent with
    `confirmPayment`, on the organization's connected account.
  - That PaymentIntent allows no redirect-based methods, like the saved-card charge and the booking
    site's card setup: a redirect would take the phone away from the app in the middle of the job.
  - The job becomes paid only from the provider's confirmation (the webhook), never from the phone.
  - Payment needs signal, so these calls are never queued in the offline outbox.
- **The API returns what the form needs.** `createJobPayment` now also returns `publicKey` and `account`,
  as the booking site's card setup does (ADR 0030). Both are null for the test provider. `Payment` gains
  `savedCard`.
- **The technician app's image allows Stripe's script and frame hosts** in its Content Security Policy,
  like the booking site (ADR 0030).
- **The office sees the money on the job panel.** It shows payments, with declines in words and the
  refunds under each payment. "Charge now" (`money.capture`) starts a payment when none is live. The
  office can refund part or all of what is left, with a reason (`money.refund`), and see the job's
  ledger lines with their totals (`money.read`).
- **Staging and the demos use a pretend card.** `POST /v1/jobs/{jobId}/payments/test-complete`
  (`money.capture`) finishes the job's pending payment as succeeded or declined. It builds the provider
  event and passes it through the same `applyProviderEvent` as the webhook, so the ledger, the paid job
  and the events are exactly what a real payment produces. It answers 404 unless the test payment
  provider is running, and that provider is refused in production. The technician app and the console
  show "Pay with test card" and "Decline" buttons only for test-provider payments.
- **The test provider works across processes.** The API saves cards and the workers charge them, each
  with its own test provider. So a saved card (`test_cus_…` with `test_pm_…`) and a payment
  (`test_pi_…`) made by the other process are recognized by their prefixes.

### Clock-out
- The technician clocks out from the route. "Clock out" replaces the main button once every stop is
  done, and it is also in the account sheet at any time. Before clocking out, the app says how many
  stops are unfinished and how many finished jobs are unpaid.
- Clock-out works without signal, like clock-in. It is refused while the clock-in itself is still
  waiting to send. Location sharing stops with it.

## Consequences
- **On staging, the whole pilot can be walked with the pretend card:** book by phone or online, order and
  receive the tires, load the van, route, do the work, take payment, refund, and see the ledger.
- **With real Stripe keys, the same steps take real cards.** That needs `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET` and `STRIPE_PUBLISHABLE_KEY` on the API, the same secret key on the workers,
  and a connected account with charges enabled.
- **Still manual or missing:**
  - Connecting a payment account means pasting an `acct_` id. Stripe Connect onboarding links come
    next.
  - There is no cash or cheque payment: a job paid that way cannot reach "paid".
  - The office cannot send the customer a payment link.
  - Distributors are manual (`manual`) until a real distributor connection exists.
