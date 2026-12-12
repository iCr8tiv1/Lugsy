# 0006. REST API with Zod contracts as the single source

- Status: accepted
- Date: 2026-12-11

## Decision
Public API under /v1/. Zod schemas in packages/contracts generate validation, OpenAPI and the SDK. Errors use RFC 9457 problem details.

## Consequences
One definition, no drift between docs, server and clients. Partners integrate with a stable, versioned API.

## Revisit when
A client needs a different protocol; add it on top of the same contracts.
