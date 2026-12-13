import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { endpoints, FEATURES, FLAGS, ORG_HEADER, PERMISSIONS, problem } from '@lugsy/contracts';
import { ORGANIZATION_KINDS } from '@lugsy/core';
import { previewRuleSet } from '@lugsy/catalog';
import type { ApiDeps } from './deps';
import { ApiError } from './errors';
import { organizationRoutes, toMyOrganization } from './routes/organizations';
import { createRouter } from './router';
import { customerRoutes } from './routes/customers';
import { pricingRoutes } from './routes/pricing';
import { quoteRoutes } from './routes/quotes';
import { jobRoutes } from './routes/jobs';
import { dispatchRoutes } from './routes/dispatch';
import { onlineBookingRoutes } from './routes/online-booking';
import { paymentRoutes, paymentWebhook } from './routes/payments';
import { supplyRoutes } from './routes/supply';
import { dispatchBoardRoutes } from './routes/dispatch-board';
import { fieldRoutes } from './routes/field';
import { trackingRoutes } from './routes/tracking';
import { intelRoutes } from './routes/intel';

const problemResponse = (status: 404 | 413 | 500, code: string, title: string, instance: string) =>
  new Response(JSON.stringify(problem({ status, code, title, instance })), { status, headers: { 'content-type': 'application/problem+json' } });

/** The LUGSY public API. Web, mobile and partner integrations are all clients of this service. */
export function createApp(deps: ApiDeps): Hono {
  const app = new Hono();
  // Browser apps on other origins (ADR 0027). Bearer tokens only, never cookies, so no credentials mode.
  const origins = new Set(deps.corsOrigins ?? []);
  if (origins.size > 0) {
    app.use(
      '*',
      cors({
        origin: (origin) => (origins.has(origin) ? origin : null),
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
        allowHeaders: ['authorization', 'content-type', 'idempotency-key', ORG_HEADER.toLowerCase(), 'x-request-id'],
        exposeHeaders: ['retry-after', 'x-request-id'],
        maxAge: 600,
      }),
    );
  }
  app.use('*', bodyLimit({ maxSize: 1024 * 1024, onError: (c) => problemResponse(413, 'request.too_large', 'Request body over 1 MB', c.req.path) }));
  app.get('/health', (c) => c.json(deps.release ? { status: 'ok', release: deps.release } : { status: 'ok' }));
  // Deeper than /health: whether the API can do its work. For monitors and dashboards, not the host's
  // restart check, so a database outage does not restart a healthy process (ADR 0029).
  app.get('/health/ready', async (c) => {
    const checks = Object.entries(deps.readiness ?? {});
    const results = await Promise.all(
      checks.map(async ([name, check]) => {
        const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000).unref?.());
        const ok = await Promise.race([check().catch(() => false), timeout]);
        return [name, ok ? 'ok' : 'down'] as const;
      }),
    );
    const ready = results.every(([, r]) => r === 'ok');
    return c.json({ status: ready ? 'ready' : 'unavailable', checks: Object.fromEntries(results), ...(deps.release ? { release: deps.release } : {}) }, ready ? 200 : 503);
  });

  const route = createRouter(app, deps);

  route(endpoints.getMeta, () => ({ api: 'lugsy' as const, version: 'v1' as const, organizationKinds: [...ORGANIZATION_KINDS] }));

  route(endpoints.getMyAccess, (_input, ctx) => {
    const { principal } = ctx.org();
    const known = <T extends string>(words: readonly T[], held: Iterable<string>) => [...held].filter((w): w is T => (words as readonly string[]).includes(w)).sort();
    return {
      orgId: principal.orgId,
      roles: [...principal.roleKeys],
      permissions: known(PERMISSIONS, principal.permissions),
      features: known(FEATURES, principal.plan.features),
      flags: known(FLAGS, principal.flags),
    };
  });

  route(endpoints.getMe, async (_input, ctx) => {
    const scope = ctx.user();
    const profile = await scope.profile();
    if (!profile) throw new ApiError(403, 'auth.no_profile', 'This sign-in has no LUGSY profile yet');
    const orgs = await scope.organizations();
    return { user: profile, organizations: orgs.map(toMyOrganization) };
  });

  route(endpoints.previewRuleSet, ({ body }) => previewRuleSet(body.ruleSet, body.samples));

  organizationRoutes(route);
  customerRoutes(route, deps);
  pricingRoutes(route);
  quoteRoutes(route);
  jobRoutes(route);
  dispatchRoutes(route);
  paymentRoutes(route, deps);
  onlineBookingRoutes(route, deps);
  supplyRoutes(route, deps);
  dispatchBoardRoutes(route);
  fieldRoutes(route, deps);
  trackingRoutes(route, deps);
  intelRoutes(route, deps);
  paymentWebhook(app, deps);

  app.notFound((c) => problemResponse(404, 'api.not_found', 'Not found', c.req.path));
  app.onError((err, c) => {
    console.error('unhandled', err);
    return problemResponse(500, 'api.internal', 'Internal error', c.req.path);
  });
  return app;
}
