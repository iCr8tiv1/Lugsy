# 0005. Transactional outbox and versioned events

- Status: accepted
- Date: 2026-12-11

## Decision
Every state change calls core.emit(), writing the event log and outbox in the same transaction. Events are versioned and schemas live in packages/contracts.

## Consequences
No lost or phantom events. Analytics, AI, webhooks and future services read one stream.

## Revisit when
Throughput needs a managed stream; the relay target changes, the pattern does not.
