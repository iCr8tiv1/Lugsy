import { Hono } from 'hono';
import { problem } from '@lugsy/contracts';
import { ORGANIZATION_KINDS } from '@lugsy/core';

/** The LUGSY public API. Web, mobile and partner integrations are all clients of this service. */
export const app = new Hono();

app.get('/health', (c) => c.json({ status: 'ok' }));

app.get('/v1/meta', (c) => c.json({ api: 'lugsy', version: 'v1', organizationKinds: ORGANIZATION_KINDS }));

app.notFound((c) =>
  c.json(problem({ title: 'Not found', status: 404, code: 'api.not_found', instance: c.req.path }), 404, {
    'content-type': 'application/problem+json',
  }),
);
