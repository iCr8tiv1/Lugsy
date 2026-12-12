# 0001. Modular monolith with module-owned schemas

- Status: accepted
- Date: 2026-12-11

## Decision
One deployable API and worker set, split into modules that each own one Postgres schema and expose only src/public.ts.

## Consequences
Any module can be extracted into its own service later without data rewrites. Requires discipline, enforced by dependency-cruiser in CI.

## Revisit when
A module's load or team size demands independent deploys.
