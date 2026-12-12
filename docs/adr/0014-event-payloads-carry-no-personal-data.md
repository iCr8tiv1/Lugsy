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

## Consequences
Erasure means deleting or scrubbing rows in module tables; the event history stays intact and
truthful without holding personal data. Some consumers make one extra lookup.

## Revisit when
A regulator or customer contract requires event-level personal data; then use per-customer
encryption keys (crypto-shredding) rather than storing it in the clear.
