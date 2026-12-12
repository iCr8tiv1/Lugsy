import { z } from 'zod';
import { defineEndpoint } from './endpoint';

export const ApiMeta = z.object({
  api: z.literal('lugsy'),
  version: z.literal('v1'),
  organizationKinds: z.array(z.string()),
});

export const getMeta = defineEndpoint({
  operationId: 'getMeta',
  method: 'GET',
  path: '/v1/meta',
  summary: 'API name, version and the organization kinds it serves',
  tags: ['meta'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: ApiMeta },
});
