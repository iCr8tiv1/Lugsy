# @lugsy/contracts

The single definition of every API operation and event. The API validates against it, `openapi.json` is generated
from it, and `@lugsy/sdk` is typed from it.

## Adding an endpoint

1. Define it with `defineEndpoint` in `src/api/<area>.ts`: method, path, permission, plan feature, `sideEffects`,
   request schemas and response schema. Money is integer cents.
2. Add it to the `endpoints` map in `src/api/index.ts`.
3. `pnpm contracts:generate` and commit `openapi.json`. CI fails if it is stale.
4. Register the handler in `apps/api` with `route(app, endpoints.x, handler)`. The handler receives validated input
   and its return value is checked against the response schema.
5. Clients call it with `client.call('x', input)`. Wrong shapes fail at compile time.

Endpoints with `sideEffects: true` require an `Idempotency-Key` header; the SDK adds one automatically.
Errors are always RFC 9457 problem details with a stable `code`.
