# 0009. H3 spatial index on locations and GPS points

- Status: accepted
- Date: 2026-12-11

## Decision
Every location and ping stores an H3 cell alongside its PostGIS point.

## Consequences
Nearest-van search, demand maps, zone pricing and forecasting share one grid.

## Revisit when
None expected.
