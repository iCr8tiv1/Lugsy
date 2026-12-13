import { createHash, randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { SpanStatusCode } from '@opentelemetry/api';
import type { z } from 'zod';
import {
  ORG_HEADER,
  problem,
  scopeOf,
  type EndpointDef,
  type EndpointOutput,
  type EndpointParsedInput,
} from '@lugsy/contracts';
import { authorize, isUuid, type Principal, type Tx, type UserScope } from '@lugsy/core';
import { IdentityUnavailableError } from '@lugsy/identity';
import type { ApiDeps } from './deps';
import { ApiError } from './errors';
import type { RateDecision } from './rate-limit';
import { requestCount, requestDuration, tracer } from './telemetry';

/** What a handler gets besides its validated input. */
export interface HandlerContext {
  correlationId: string;
  /** The signed-in user, on every endpoint that is not public. */
  userId: string | null;
  /**
   * The request's Idempotency-Key. Org endpoints replay stored responses automatically; public
   * endpoints with side effects (online booking) use it to make their own writes retry-safe.
   */
  idempotencyKey: string | null;
  /** The signed-in person's email, only when the identity provider has verified it. Null otherwise. */
  verifiedEmail: string | null;
  /** The caller's network address (from the proxy header only when TRUST_PROXY is on), for extra per-address limits. */
  clientAddress: string;
  /** The selected organization: who is acting and the request's transaction. Org-scoped endpoints only. */
  org(): { principal: Principal; tx: Tx };
  /** The user-only context. Endpoints with permission 'authenticated' only. */
  user(): UserScope;
}

type Handler<E extends EndpointDef> = (input: EndpointParsedInput<E>, ctx: HandlerContext) => Promise<EndpointOutput<E>> | EndpointOutput<E>;

interface Outcome {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

const PROBLEM = { 'content-type': 'application/problem+json' };

const fail = (
  status: number,
  code: string,
  title: string,
  detail?: string,
  headers?: Record<string, string>,
  related?: Array<{ type: string; id: string }>,
): Outcome => ({
  status,
  body: { status, code, title, ...(detail === undefined ? {} : { detail }), ...(related === undefined ? {} : { related }) },
  headers: { ...PROBLEM, ...headers },
});

const issuesOf = (where: string, err: z.ZodError) =>
  err.issues.map((i) => `${where}${i.path.length ? '.' + i.path.join('.') : ''}: ${i.message}`).join('; ');

const rateHeaders = (d: RateDecision): Record<string, string> => ({
  'RateLimit-Limit': String(d.limit),
  'RateLimit-Remaining': String(d.remaining),
  'RateLimit-Reset': String(d.resetSeconds),
  ...(d.allowed ? {} : { 'Retry-After': String(d.retryAfterSeconds) }),
});

const limited = (d: RateDecision, who: string) =>
  fail(429, 'rate.limited', 'Too many requests', `Limit of ${d.limit} requests per minute for this ${who}.`, rateHeaders(d));

class ResponseContractError extends Error {}

function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const first = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (first) return first;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function notAvailable(what: string): never {
  throw new Error(`${what} is not available on this endpoint`);
}

/**
 * Returns route(), which registers one contract endpoint behind the full access pipeline:
 * request id → sign-in → rate limits → Idempotency-Key → contract validation →
 * organization access, permission and plan feature → idempotent replay → handler →
 * response validation. Org-scoped work runs in one tenant transaction that commits only on success.
 */
export function createRouter(app: Hono, deps: ApiDeps) {
  return function route<E extends EndpointDef>(endpoint: E, handler: Handler<E>): void {
    const scope = scopeOf(endpoint.permission);
    const honoPath = endpoint.path.replace(/\{(\w+)\}/g, ':$1');

    async function pipeline(c: Context, correlationId: string, span: { setAttribute(k: string, v: string): void }): Promise<Outcome> {
      // 1. Sign-in and the first rate limit (per address for anonymous calls, per user otherwise).
      let userId: string | null = null;
      let verifiedEmail: string | null = null;
      let rate: RateDecision;
      const ipBucket = () => deps.rateLimiter.take(`ip:${clientIp(c, deps.trustProxy)}`, deps.limits.ipPerMinute, deps.now());
      if (scope === 'public') {
        rate = ipBucket();
        if (!rate.allowed) return limited(rate, 'address');
      } else {
        const header = c.req.header('authorization');
        const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
        if (!token) {
          const r = ipBucket();
          if (!r.allowed) return limited(r, 'address');
          return fail(401, 'auth.required', 'Sign-in required', undefined, { 'WWW-Authenticate': 'Bearer' });
        }
        const identity = await deps.identity.verify(token);
        if (!identity) {
          const r = ipBucket();
          if (!r.allowed) return limited(r, 'address');
          return fail(401, 'auth.invalid', 'The access token is invalid or expired', undefined, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
        }
        userId = identity.userId;
        verifiedEmail = identity.emailVerified ? identity.email : null;
        rate = deps.rateLimiter.take(`user:${userId}`, deps.limits.userPerMinute, deps.now());
        if (!rate.allowed) return limited(rate, 'user');
      }

      // 2. Idempotency-Key presence, then the request against its contract. No database yet.
      const idempotencyKey = c.req.header('idempotency-key');
      if (endpoint.sideEffects && (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 200)) {
        return fail(400, 'request.idempotency_key_required', 'Idempotency-Key required', 'Send a unique key of 8 to 200 characters per intended change.');
      }
      let rawBody = '';
      const parsed: Record<string, unknown> = {};
      const sources: Array<[string, z.ZodType | undefined, () => Promise<unknown> | unknown]> = [
        ['params', endpoint.request.params, () => c.req.param()],
        ['query', endpoint.request.query, () => c.req.query()],
        [
          'body',
          endpoint.request.body,
          async () => {
            rawBody = await c.req.text();
            try {
              return JSON.parse(rawBody) as unknown;
            } catch {
              return undefined;
            }
          },
        ],
      ];
      for (const [where, schema, read] of sources) {
        if (!schema) continue;
        const result = schema.safeParse(await read());
        if (!result.success) return fail(422, 'request.invalid', 'Request does not match the contract', issuesOf(where, result.error));
        parsed[where] = result.data;
      }
      const input = parsed as EndpointParsedInput<E>;

      const finish = (output: unknown): unknown => {
        const checked = endpoint.response.body.safeParse(output);
        if (!checked.success) throw new ResponseContractError(issuesOf('response', checked.error));
        return checked.data;
      };
      const base = { correlationId, userId, verifiedEmail, idempotencyKey: idempotencyKey ?? null, clientAddress: clientIp(c, deps.trustProxy) };
      const withRate = (o: Outcome): Outcome => ({ ...o, headers: { ...rateHeaders(rate), ...o.headers } });

      // 3a. Public and user-only endpoints.
      if (scope === 'public') {
        const out = await handler(input, { ...base, org: () => notAvailable('org()'), user: () => notAvailable('user()') });
        return withRate({ status: endpoint.response.status, body: finish(out) });
      }
      if (scope === 'user') {
        const uid = userId as string;
        // A throw anywhere below rolls the transaction back and becomes problem details.
        return deps.tenancy.forUser({ userId: uid, correlationId }, async (userScope) => {
          const out = await handler(input, { ...base, org: () => notAvailable('org()'), user: () => userScope });
          return withRate({ status: endpoint.response.status, body: finish(out) });
        });
      }

      // 3b. Organization endpoints.
      const orgId = c.req.header(ORG_HEADER);
      if (!orgId) return fail(400, 'request.org_required', 'Organization required', `Send the ${ORG_HEADER} header.`);
      if (!isUuid(orgId)) return fail(400, 'request.org_invalid', 'Organization id must be a UUID');
      span.setAttribute('lugsy.org_id', orgId);
      const uid = userId as string;

      // One transaction: a throw anywhere below rolls back the work and the idempotency claim together.
      return deps.tenancy.forOrg({ userId: uid, orgId, correlationId }, async (s) => {
          if (!s.access.ok) {
            return s.access.reason === 'org_inactive'
              ? fail(403, 'org.inactive', 'This organization is not active')
              : fail(403, 'auth.not_member', 'Not a member of this organization');
          }
          const principal = s.access.principal;
          const denial = authorize(principal, endpoint.permission, endpoint.feature, endpoint.flag);
          if (denial) return fail(denial.status, denial.code, denial.code === 'plan.feature_unavailable' ? 'Not included in your plan' : denial.code === 'flag.off' ? 'Not switched on for your organization yet' : 'Not allowed', denial.detail);

          const orgRate = deps.rateLimiter.take(`org:${orgId}`, principal.plan.limits.apiRequestsPerMinute, deps.now());
          if (!orgRate.allowed) return limited(orgRate, 'organization');
          rate = orgRate.remaining < rate.remaining ? orgRate : rate;

          let requestHash = '';
          if (endpoint.sideEffects) {
            const key = idempotencyKey as string;
            const query = new URL(c.req.url).search;
            requestHash = createHash('sha256').update(`${endpoint.method}\n${c.req.path}\n${query}\n${rawBody}`).digest('hex');
            const claim = await s.idempotency.claim(key, requestHash);
            if (claim.kind === 'mismatch') {
              return fail(422, 'request.idempotency_key_reused', 'Idempotency-Key reused', 'This key was already used for a different request.');
            }
            if (claim.kind === 'replay') {
              // A stored response can be a problem, e.g. after the customer it described was erased.
              const stored = claim.response;
              const problemHeaders = stored.status >= 400 ? PROBLEM : {};
              return withRate({ status: stored.status, body: stored.body, headers: { 'Idempotent-Replayed': 'true', ...problemHeaders } });
            }
          }

          const out = await handler(input, { ...base, org: () => ({ principal, tx: s.tx }), user: () => notAvailable('user()') });
          const body = finish(out);
          if (endpoint.sideEffects) await s.idempotency.record(idempotencyKey as string, { status: endpoint.response.status, body });
          return withRate({ status: endpoint.response.status, body });
        });
    }

    app.on(endpoint.method, honoPath, async (c) => {
      const incoming = c.req.header('x-request-id');
      const correlationId = isUuid(incoming) ? incoming.toLowerCase() : randomUUID();
      const started = deps.now();
      return tracer.startActiveSpan(`api ${endpoint.operationId}`, async (span) => {
        span.setAttribute('lugsy.operation_id', endpoint.operationId);
        span.setAttribute('lugsy.correlation_id', correlationId);
        let outcome: Outcome;
        try {
          outcome = await pipeline(c, correlationId, span);
        } catch (e) {
          outcome = errorOutcome(e, endpoint.operationId, correlationId);
          span.recordException(e instanceof Error ? e : new Error(String(e)));
        }
        if (outcome.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute('http.response.status_code', outcome.status);
        span.end();
        const attrs = { operation: endpoint.operationId, status: String(outcome.status) };
        requestCount.add(1, attrs);
        requestDuration.record(deps.now() - started, attrs);

        const isProblem = outcome.headers?.['content-type'] === PROBLEM['content-type'];
        const body = isProblem
          ? problem({
              ...(outcome.body as { status: number; code: string; title: string; detail?: string; related?: Array<{ type: string; id: string }> }),
              instance: c.req.path,
              correlationId,
            })
          : outcome.body;
        return new Response(JSON.stringify(body), {
          status: outcome.status,
          headers: { 'content-type': 'application/json', ...outcome.headers, 'x-request-id': correlationId },
        });
      });
    });
  };
}

function errorOutcome(e: unknown, operationId: string, correlationId: string): Outcome {
  if (e instanceof ApiError) return fail(e.status, e.code, e.title, e.detail, undefined, e.related);
  if (e instanceof IdentityUnavailableError) return fail(503, 'auth.unavailable', 'Sign-in is temporarily unavailable', undefined, { 'Retry-After': '5' });
  if (e instanceof ResponseContractError) {
    console.error(`[${correlationId}] response for ${operationId} broke its contract: ${e.message}`);
    return fail(500, 'api.response_invalid', 'Internal error');
  }
  console.error(`[${correlationId}] ${operationId} failed`, e);
  return fail(500, 'api.internal', 'Internal error');
}
