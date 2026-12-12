# 0008. The API is its own service

- Status: accepted
- Date: 2026-12-11

## Decision
The API runs as a standalone Hono service. Web, mobile and partner integrations are all clients.

## Consequences
The same API serves every client and partner. Web framework choices never constrain the backend.

## Revisit when
None expected.
