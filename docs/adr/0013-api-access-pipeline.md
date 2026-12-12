# 0013. The API access pipeline: sign-in, tenant transaction, idempotency, rate limits

- Status: accepted
- Date: 2026-12-11

## Context
Every request must prove who is calling, act for exactly one organization, respect roles and plans,
survive retries without doing work twice, and be cheap to refuse when abusive. This has to hold for a
solo operator and an enterprise without a rewrite.

## Decision
1. **Sign-in** is a bearer JWT verified by the identity adapter (`adapters/identity`) against the
   issuer's public keys (JWKS) or, for legacy issuers, an HS256 secret, never both. Stage 0 issuer:
   Supabase Auth. Changing provider changes the adapter only.
2. **Organization selection** is the `Lugsy-Org-Id` header. Each org-scoped request runs in one
   Postgres transaction as `lugsy_app` with `app.org_id` and `app.user_id` set, so row-level security
   decides what is visible. Membership, roles and plan are loaded inside that transaction.
   `GET /v1/me` runs in a user-only context (no org) where policies expose only the caller's own
   profile and memberships.
3. **Permissions and features** are declared on each endpoint in `@lugsy/contracts` and checked by
   the router before any handler runs. An organization's own role replaces the standard role with
   the same key.
4. **Idempotency** keys are stored in `core.idempotency_keys` inside the same transaction as the
   work. Concurrent duplicates block on the primary key and replay the first response; failures roll
   the claim back so retries run again. Only successful responses are stored.
5. **Rate limits** are token buckets: per address for anonymous calls and failed sign-ins, per user,
   and per organization from the plan's `api_rpm`. Stage 0 keeps buckets in memory (one API process).
6. **The API logs in as `lugsy_api`**: login, no inherited privileges, no RLS bypass. It refuses to
   start serving if its login is a superuser or bypasses RLS.

## Consequences
One code path enforces access for every endpoint; handlers receive a principal and a transaction and
cannot forget a check. In-memory rate limits are per process, so they become approximate once the API
runs more than one instance. Idempotency keys accumulate and need a retention job (workers, PR 06).

## Revisit when
- The API runs more than one instance: move rate-limit buckets to a shared store behind `RateLimiter`.
- Machine clients arrive (feature `api_keys`): add API-key verification beside JWTs in the adapter.
- A customer needs SSO (feature `sso`): the identity adapter verifies their issuer too.
