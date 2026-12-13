# 0030. The booking site's card form and address lookup

- Status: accepted
- Date: 2026-12-13

## Context
ADR 0029 left two gaps before the booking site can take real customers. Staging saves a pretend card
with a button, and addresses get made-up points from a test geocoder. Cards must be collected by the
payment provider, never by LUGSY (CLAUDE.md, "Never"). Each company charges on its own Stripe connected
account (ADR 0012, 0020). Address points are stored on customer locations and drawn on our own dispatch
board, so the provider's terms must allow both.

## Decision
### Address lookup: Geocodio
- **Geocodio, behind `adapters/maps` (`MAPS_PROVIDER=geocodio`, `GEOCODIO_API_KEY`).** Its terms allow
  storing points and showing them on any map. The cost is 2,500 free lookups a day, then $1 per 1,000.
  LUGSY works in the US.
- We looked at two others:
  - Google's Geocoding API limits stored coordinates to 30 days and forbids using them with a non-Google
    map.
  - Mapbox allows storage only on its permanent tier: $5 per 1,000, with no free allowance.
- Requests use API v2.2. The address goes in as parts (street, street2, city, state, postal code,
  country). The key goes in a header, so it never appears in a logged URL.
- Rooftop and point matches count as `exact`. Interpolated, nearest-rooftop, intersection and
  street-centre matches count as `street`.
- Town, county or state matches, and matches scoring under 0.8, count as not found, as Geocodio advises:
  a technician needs a street.
- An unreadable address (422) is "not found". A refused key, rate limiting, a server error or no answer
  throws `GeocoderUnavailable`, which the API answers as `503 maps.unavailable`, so the customer can
  retry.
- **The server places bookings itself.** With lookup on, creating an online booking looks the address up
  and uses that point, ignoring the browser's. A booking cannot pair one address with another place's
  coordinates, and the service-area check uses the real point. With lookup off, the browser's point is
  used, as before.
- **Lookups cost money, so they are limited**: 20 a minute per visitor (`RATE_LIMIT_GEOCODES_PER_MINUTE`)
  on the public booking page, on top of the general limit. A booking's own lookup falls under the booking
  limit. The adapter does not call the provider for an address without a street plus a town and state,
  or a ZIP.
- Production keeps lookup off until the key is set. Development and staging keep the test geocoder.

### The card form: the provider's own, behind `@lugsy/payments-adapter/browser`
- Browser apps call `mountCardForm(element, setup)` and never name the provider (rule 9). For Stripe it
  loads Stripe.js only when the form is mounted, using Stripe's own loader (`@stripe/stripe-js/pure`),
  which loads it from js.stripe.com as Stripe requires.
- The form is mounted on the **organization's connected account** (`stripeAccount`), where the
  SetupIntent was made.
- It uses the Payment Element limited to cards: the SetupIntent allows no redirect-based methods, and
  wallet buttons are off. It confirms with `redirect: 'if_required'`. A bank check (3-D Secure) opens in
  Stripe's own frame.
- Card details go from Stripe's frames to Stripe. LUGSY's page and servers never see them.
- **The booking API returns what the form needs.** `cardSetup` gains `publicKey` (the publishable key)
  and `account` (the organization's connected account). Both are public by design, and null for the test
  provider, which has no form.
- The API needs `STRIPE_PUBLISHABLE_KEY` with Stripe, and refuses a live secret key with a test
  publishable key, or the reverse.
- After the card is saved, the page asks the API to confirm. It retries a few times while Stripe still
  reports the card as being checked; the webhook also books the job (ADR 0021).
- **Content Security Policy.** The booking site's image allows Stripe's script and frame hosts, as
  Stripe publishes them (`js.stripe.com`, `*.js.stripe.com`, `hooks.stripe.com`). It sets them through
  `CSP_SCRIPT_EXTRA` and `CSP_FRAME_EXTRA` in the shared Caddyfile. The other apps still allow scripts
  and frames from themselves only.
- Staging keeps the test provider and its button until Stripe keys are set there.

## Consequences
- The booking site can take real bookings once these are set:
  - a Geocodio key;
  - Stripe keys, including the publishable key;
  - a company's connected account with charges enabled.
- The office console still has no form to add a customer address. When it gets one, it should use the
  same geocoder through an authenticated endpoint.
- Geocodio covers North America and the UK. Expanding elsewhere means another provider behind the same
  adapter.
