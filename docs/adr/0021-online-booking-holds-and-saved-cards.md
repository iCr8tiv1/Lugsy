# 0021. Online booking: a held window, a saved card, and one transaction to book

- Status: accepted
- Date: 2026-12-12

## Context
Step 11 lets a customer book on an organization's own booking page: pick tires for their size, pick an
arrival window, give an address, and leave a card. The card must be kept for a charge after the install
(step 10 charges then), not charged at booking. Bookings are often days out, longer than a card
authorization lasts, so "holding" the card means saving it with the provider, not authorizing an amount.

## Decision
- **The booking page is the organization's choice.** `PUT /v1/booking-page` sets its address (slug) and
  how it offers time: window length, jobs per technician per window, lead time, horizon, and how long a
  window is held. Off by default; `enabled` is the switch. A public request names the page; the database
  function `booking.org_for_page` turns an enabled page's address into its organization and answers
  nothing else. Everything after runs inside that organization under row-level security as a system action.
- **Tires and prices are the organization's data** (`/v1/tire-offers`). The booking page prices each offer
  in full with the published price list (`previewPrice`, the same engine and rules as quotes). The customer
  sends back the total they saw; if it no longer matches, the booking is refused, never repriced.
- **Windows come from a grid in local clock time** (8–10, 10–12 …, in the organization's time zone, with
  daylight-saving days handled). Room in a window = technicians whose shift covers it, in a van that takes
  the wheel size, times jobs per window, less every unfinished job and live hold overlapping it. The count
  is conservative on purpose.
- **A booking holds one place** (`dispatch.holds`) while the customer saves a card. Holding takes one lock
  per organization and re-counts inside it, so two customers cannot take the last place. A hold counts until
  it expires or is released. Confirming turns a live hold into the job's place; an expired hold succeeds only
  if the window still has room.
- **The card is saved with the provider, not charged** (Stripe SetupIntent on the organization's connected
  account). LUGSY keeps only the provider's references. The provider's customer carries no name, email or
  phone. After the install, `createPayment` charges the saved card with the customer not present. If it is
  declined, the same provider payment stays open and the customer pays on site with another card.
- **Booking is one transaction, run once.** Customer, vehicle, location, quote (accepted) and job are created
  together when the card is saved. This runs from whichever comes first, the customer's confirm call
  (which asks the provider) or the provider's webhook; both lock the booking first, so it happens once and
  cannot deadlock. A booking that can no longer be booked ends as `failed`, with the reason
  (`window_taken`, `price_changed`, `expired`), its hold released and its saved card removed.
- **Personal details are kept once.** A booking keeps the customer's details only until it is confirmed
  (they move into the customer record, which erasure covers), fails, or is abandoned. The retention
  worker expires bookings abandoned for a day; its system role may see only which organizations have
  some, never the details. Erasing a customer also removes the cards saved for their jobs.
- **Where the orchestration lives.** The booking flow spans booking, catalog, quote, jobs, dispatch and
  money, whose dependencies run one way (booking → quote → jobs → dispatch). It lives in the API
  (`apps/api/src/online-booking/flow.ts`) as a use case over module public interfaces, so no module
  depends on one above it. Each module still owns its rows.
- **Abuse limits.** Public calls share the per-address limit, and starting a booking has its own lower one
  (`RATE_LIMIT_BOOKINGS_PER_MINUTE`, default 3), because each booking holds a place.

## Consequences
A customer can book and leave a card in one visit, and the organization gets an ordinary job, quote and
customer record. Retries are safe end to end: the same Idempotency-Key returns the same booking and card
form, and existing provider objects are read back rather than created again. Booking outcomes are counted
(`lugsy.bookings`). The fix that reads existing payments back (rather than re-creating them under an
expired idempotency key) also closes a gap in step 10's retry path.

## Not yet, and what to watch
- No bot check yet beyond rate limits. Many addresses could hold every window for its hold time. A
  challenge (e.g. Turnstile) behind an adapter is the next step if abuse appears.
- Staff can still book or assign beyond the online count; holds protect only online bookings from each other.
- Removed saved cards are forgotten by LUGSY, but not yet detached at the provider.
- No confirmation message to the customer yet (messaging is step 17). There is no customer sign-in, and
  no self-service reschedule or cancel.
- Customer addresses are taken as given (latitude and longitude from the booking page's map). A geocoding
  adapter comes later.
- Nothing has run against live Stripe until test keys are provided.

## Revisit when
Abuse shows up (add a bot check), partner companies take online jobs (who holds capacity changes), or the
single lock per organization becomes a bottleneck under load.
