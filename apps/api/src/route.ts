import type { Context, Hono } from 'hono';
import type { z } from 'zod';
import { problem, type EndpointDef, type EndpointOutput, type EndpointParsedInput } from '@lugsy/contracts';

const problemJson = (c: Context, body: ReturnType<typeof problem>) =>
  c.json(body, body.status as 400, { 'content-type': 'application/problem+json' });

const issuesOf = (where: string, err: z.ZodError) =>
  err.issues.map((i) => `${where}${i.path.length ? '.' + i.path.join('.') : ''}: ${i.message}`).join('; ');

/**
 * Registers one contract endpoint. Validates params, query and body against the contract,
 * requires an Idempotency-Key on calls with side effects, and checks the response matches
 * the contract before sending it. Handlers never parse input themselves.
 */
export function route<E extends EndpointDef>(
  app: Hono,
  endpoint: E,
  handler: (input: EndpointParsedInput<E>, c: Context) => Promise<EndpointOutput<E>> | EndpointOutput<E>,
): void {
  const honoPath = endpoint.path.replace(/\{(\w+)\}/g, ':$1');
  app.on(endpoint.method, honoPath, async (c) => {
    if (endpoint.sideEffects) {
      const key = c.req.header('idempotency-key');
      if (!key || key.length < 8 || key.length > 200) {
        return problemJson(c, problem({ title: 'Idempotency-Key required', status: 400, code: 'request.idempotency_key_required', instance: c.req.path }));
      }
    }

    const parsed: Record<string, unknown> = {};
    const checks: Array<[string, z.ZodType | undefined, () => Promise<unknown> | unknown]> = [
      ['params', endpoint.request.params, () => c.req.param()],
      ['query', endpoint.request.query, () => c.req.query()],
      ['body', endpoint.request.body, async () => c.req.json().catch(() => undefined)],
    ];
    for (const [where, schema, read] of checks) {
      if (!schema) continue;
      const result = schema.safeParse(await read());
      if (!result.success) {
        return problemJson(c, problem({ title: 'Request does not match the contract', status: 422, code: 'request.invalid', detail: issuesOf(where, result.error), instance: c.req.path }));
      }
      parsed[where] = result.data;
    }

    const output = await handler(parsed as EndpointParsedInput<E>, c);
    const checked = endpoint.response.body.safeParse(output);
    if (!checked.success) {
      console.error(`response for ${endpoint.operationId} broke its contract: ${issuesOf('response', checked.error)}`);
      return problemJson(c, problem({ title: 'Internal error', status: 500, code: 'api.response_invalid', instance: c.req.path }));
    }
    return c.json(checked.data as object, endpoint.response.status);
  });
}
