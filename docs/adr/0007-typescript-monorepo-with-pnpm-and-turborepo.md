# 0007. TypeScript monorepo with pnpm and Turborepo

- Status: accepted
- Date: 2026-12-11

## Decision
All apps, modules, engines and packages live in one repo with workspace packages.

## Consequences
Atomic changes across contracts, server and clients. Shared lint, types and CI.

## Revisit when
The repo grows past what one CI pipeline can build quickly; split CI by affected packages first.
