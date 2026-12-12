# 0004. UUIDv7 identifiers

- Status: accepted
- Date: 2026-12-11

## Decision
All primary keys are UUIDv7, generated in the database.

## Consequences
Time-ordered inserts, globally unique across shards, cells and imports.

## Revisit when
Postgres native uuidv7() becomes available; swap the function, keep the format.
