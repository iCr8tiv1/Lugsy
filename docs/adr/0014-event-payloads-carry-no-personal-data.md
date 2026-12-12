# 0014. Event payloads carry no personal data

- Status: accepted
- Date: 2026-12-11

## Context
`core.event_log` is append-only by design (ADR 0005): rows cannot be edited or deleted. Customers can
ask for their personal data to be erased. Anything personal written into an event could never be
removed.

## Decision
Event payloads carry ids, counts, flags and coarse facts only: no names, emails, phone numbers, VINs,
plates, exact addresses or coordinates. Changes are described by which fields changed, not their new
values. Location events carry the H3 resolution 7 cell (about 5 km²), which is enough for demand
maps and forecasting but does not point at a home. Consumers that need details read them through the
owning module, which can erase them.

A contracts test fails if any registered payload schema has a field with a personal-data name.

## Erasure
`POST /v1/customers/{id}/erase` (permission `customers.erase`, owners by default, explicit
confirmation) scrubs in one transaction: the customer's name, email, phone and app login; vehicle VINs
and plates; location addresses, labels and notes, with the map point snapped to a ~5 km grid; the
search terms; and every stored API response about the customer or its vehicles and locations, which
then replays as 410 `customer.erased`. Ids, jobs, payments and events stay, anonymous.

## Consequences
The event history stays intact and truthful without holding personal data. Some consumers make one
extra lookup. Every new store of personal data must be added to erasure in the same pull request.

## Revisit when
A regulator or customer contract requires event-level personal data; then use per-customer
encryption keys (crypto-shredding) rather than storing it in the clear.
