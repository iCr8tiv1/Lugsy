# 0002. Postgres with PostGIS, on Supabase at Stage 0

- Status: accepted
- Date: 2026-12-11

## Decision
Postgres 16+ with PostGIS and ltree. Supabase hosts it at Stage 0 for auth, storage and realtime; nothing in the schema depends on Supabase.

## Consequences
One proven database for relational, spatial and event data. Moving to another managed Postgres is a data move.

## Revisit when
Write volume approaches a single primary's limit (Stage 2–3).
