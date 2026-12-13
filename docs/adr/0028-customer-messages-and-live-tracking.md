# 0028. Customer messages and live tracking

- Status: accepted
- Date: 2026-12-12

## Context
Customers need to hear that they are booked, when the technician is on the way, and when the job is
done, and to follow the van like a ride. People invited to join a company need an email (ADR 0022 left
invitations un-emailed). Messages go through outside providers that can be slow, down, or refuse an
address. Events are delivered at least once and roughly in order (ADR 0016), so a message can be handled
twice or late. Links in messages get forwarded.

## Decision
- **A `messages` module owns what was sent.** `messages.messages` has one row per event, kind and
  channel: sent, failed (the provider refused for good) or skipped (with the reason: no address, no
  consent, customer erased, channel off, outdated). It holds no address, phone number or words: the
  recipient is looked up through the customer or invitation when sending, and the words come from the
  template named by the kind. Rows are never changed. `message.sent` and `message.not_sent` events carry
  ids and the kind only. `GET /v1/jobs/{id}/messages` shows the office what a customer was told.
- **Consumers send in reaction to events:** a job booked (confirmation), rescheduled (new time), on the
  way (with the tracking link), installed (done), cancelled; and `member.invited` (the invitation email).
  - Once per event: the row is written in the same transaction as the delivery record, and the provider
    gets the idempotency key `lugsy-{event}-{kind}-{channel}`, so a send whose transaction rolled back is
    dropped by the provider when retried. A provider that is busy or down throws; nothing is recorded and
    the relay retries the event with backoff. A text provider without idempotency keys could repeat a
    text in that rare case; we accept it.
  - Still true when handled: a late "on the way" for a job already done, or a confirmation of a window
    that has since moved, is recorded as skipped (outdated) instead of sent.
- **Email needs no separate agreement; texts do.** `booking.customers.texts_ok` is off unless the
  customer said yes (the booking form's "Text me updates" box, or the office recording it). Removing the
  phone number or erasing the customer clears it. Every text ends with "Reply STOP to stop texts."
- **Providers sit behind `adapters/messaging`** (rule 9): Resend for email (it honours idempotency keys),
  and a recording sender for tests, local development and staging. A real SMS provider is added when an
  organization turns texts on. Production refuses the recording senders, so customers are never told a
  message was sent when it was not.
- **Tracking links.** One per job (`jobs.tracking_links`), made when a message first needs it, so a
  resent message carries the same link. The token is 24 random bytes in the URL's fragment (`#…`), which
  browsers never send to servers or put in referrers. `GET /v1/public/track/{token}` needs no sign-in; a
  security-definer function maps the token to its organization and job, and nothing else is readable
  without an organization. The token is stored as is: anyone who can read the table can already read the
  job. Links stop working three days after a finished job last changed.
- **What a link shows.** The stage, the window, the company's name, the technician's first name once
  assigned, and — only while they are on the way and the van reported in the last 10 minutes — the van's
  position and an arrival estimate from the company's own travel speed and road factor (the dispatch
  engine's `arrivalMinutes`). Never the customer's name, address, vehicle or price; the address is used
  for the estimate and not returned.
- **The customer's page is `apps/web`.** It polls every 15 seconds while the van is on the way and a
  minute otherwise, and keeps the last answer on screen with a note when the connection drops. It draws
  the van's progress as a road, not a map: a map needs a maps provider behind an adapter, which comes with
  routing. Both web apps are static images (Caddy, `tools/static/Caddyfile`) with a content security
  policy.
- **Invited staff join from the technician app** until the office console exists: create an account
  with the invited email, confirm it, and accept.

## Consequences
- Every message is explainable from its row: what kind, which channel, and why it was not sent.
- Staging records messages without sending them until a LUGSY sending domain is verified with the
  provider; setting `MESSAGING_EMAIL_PROVIDER=resend` turns real email on with no code change.
- Messages are in English with fixed words. Organizations editing their own messages, more languages,
  quiet hours for texts and inbound STOP handling come with a real SMS provider.
- Tests: templates (length, plain characters, escaping), the adapter (keys, final vs retry), the module
  against Postgres (consent, erasure, once per event, busy and refusing providers, outdated events,
  invitations, tenancy), tracking (stages, fresh positions only, nothing personal, expiry), the relay end
  to end (including every event delivered twice), and the API.
