# 0003. Pooled multi-tenancy with row-level security

- Status: accepted
- Date: 2026-12-11

## Decision
Every business row carries org_id. The API connects as lugsy_app and sets app.org_id per transaction; RLS enforces isolation. Foreign keys include org_id.

## Consequences
Isolation holds even if application code has a bug. org_id is the future sharding and cell-routing key.

## Revisit when
A customer contractually requires a dedicated database (supported as an isolation tier).
