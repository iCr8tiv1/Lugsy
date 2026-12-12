import { Hono } from 'hono';
import { endpoints, problem } from '@lugsy/contracts';
import { ORGANIZATION_KINDS } from '@lugsy/core';
import { previewRuleSet } from '@lugsy/catalog';
import { route } from './route';

/** The LUGSY public API. Web, mobile and partner integrations are all clients of this service. */
export const app = new Hono();

app.get('/health', (c) => c.json({ status: 'ok' }));

route(app, endpoints.getMeta, () => ({ api: 'lugsy' as const, version: 'v1' as const, organizationKinds: [...ORGANIZATION_KINDS] }));

route(app, endpoints.previewRuleSet, ({ body }) => previewRuleSet(body.ruleSet, body.samples));

app.notFound((c) =>
  c.json(problem({ title: 'Not found', status: 404, code: 'api.not_found', instance: c.req.path }), 404, {
    'content-type': 'application/problem+json',
  }),
);
