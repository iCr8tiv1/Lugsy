import { z } from 'zod';
import { ProblemDetails } from './problem';
import type { EndpointDef } from './api/endpoint';
import { ORG_HEADER, scopeOf } from './access';

type Json = Record<string, unknown>;

const schemaOf = (s: z.ZodType, io: 'input' | 'output'): Json => {
  const js = z.toJSONSchema(s, { io, unrepresentable: 'any' }) as Json;
  delete js.$schema;
  return js;
};

const paramsOf = (s: z.ZodType | undefined, where: 'path' | 'query'): Json[] => {
  if (!s) return [];
  const js = schemaOf(s, 'input') as { properties?: Record<string, Json>; required?: string[] };
  return Object.entries(js.properties ?? {}).map(([name, schema]) => ({
    name,
    in: where,
    required: where === 'path' || (js.required ?? []).includes(name),
    schema,
  }));
};

const problemResponse = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
});

/** Builds the OpenAPI 3.1 document from the endpoint map. Deterministic: same input, same bytes. */
export function buildOpenApi(endpoints: Record<string, EndpointDef>, version: string): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const e of Object.values(endpoints).sort((a, b) => a.operationId.localeCompare(b.operationId))) {
    const scope = scopeOf(e.permission);
    const responses: Json = {
      [String(e.response.status)]: {
        description: 'Success',
        content: { 'application/json': { schema: schemaOf(e.response.body, 'output') } },
      },
      '400': problemResponse('Bad request'),
    };
    if (scope !== 'public') responses['401'] = problemResponse('Not signed in, or the token is invalid');
    if (scope === 'org') responses['403'] = problemResponse('Not a member, missing permission, or the plan lacks the feature');
    responses['422'] = problemResponse('The request did not match the contract, or an Idempotency-Key was reused with a different request');
    responses['429'] = problemResponse('Rate limited; see Retry-After');
    const op: Json = {
      operationId: e.operationId,
      summary: e.summary,
      tags: [...e.tags],
      'x-lugsy-permission': e.permission,
      'x-lugsy-feature': e.feature,
      security: scope === 'public' ? [] : [{ bearer: [] }],
      parameters: [
        ...paramsOf(e.request.params, 'path'),
        ...paramsOf(e.request.query, 'query'),
        ...(scope === 'org'
          ? [{ name: ORG_HEADER, in: 'header', required: true, description: 'The organization to act for', schema: { type: 'string', format: 'uuid' } }]
          : []),
        ...(e.sideEffects
          ? [
              {
                name: 'Idempotency-Key',
                in: 'header',
                required: true,
                description: 'Unique per intended change. A retry with the same key and request returns the stored response.',
                schema: { type: 'string', minLength: 8, maxLength: 200 },
              },
            ]
          : []),
      ],
      responses,
    };
    if (e.request.body) {
      op.requestBody = { required: true, content: { 'application/json': { schema: schemaOf(e.request.body, 'input') } } };
    }
    const methods = (paths[e.path] ??= {});
    methods[e.method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'LUGSY API',
      version,
      description: 'Generated from @lugsy/contracts. Do not edit by hand: run `pnpm contracts:generate`.',
    },
    servers: [{ url: 'https://api.lugsy.com' }],
    paths,
    components: {
      schemas: { ProblemDetails: schemaOf(ProblemDetails, 'output') },
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    },
  };
}
