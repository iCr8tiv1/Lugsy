import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import { defineEndpoint, ProblemDetails } from '@lugsy/contracts';
import { ApiError } from '../src/errors';
import { createRouter } from '../src/router';
import { createMemoryRateLimiter } from '../src/rate-limit';
import { headers, ids, makeTestApp } from './harness';

/** A test-only endpoint with side effects, to exercise idempotency through the real pipeline. */
const createThing = defineEndpoint({
  operationId: 'createThing',
  method: 'POST',
  path: '/test/things',
  summary: 'test',
  tags: ['test'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { body: z.object({ name: z.string() }) },
  response: { status: 201, body: z.object({ name: z.string(), run: z.number().int() }) },
});

function thingsApp(opts: { gate?: Promise<void>; limits?: { ipPerMinute: number; userPerMinute: number } } = {}) {
  const t = makeTestApp(opts.limits ? { limits: opts.limits } : {});
  const app = new Hono();
  let runs = 0;
  createRouter(app, t.deps)(createThing, async ({ body }) => {
    runs += 1;
    const run = runs;
    if (opts.gate && run === 1) await opts.gate;
    if (body.name === 'conflict') throw new ApiError(409, 'thing.conflict', 'Already exists');
    if (body.name === 'crash') throw new Error('database fell over');
    if (body.name === 'liar') return { name: 42 } as unknown as { name: string; run: number };
    return { name: body.name, run };
  });
  const send = (name: string, key?: string, who: 'owner' | 'tech' = 'owner') =>
    app.request('/test/things', { method: 'POST', headers: headers(who, ids.fleet, key ? { 'idempotency-key': key } : {}), body: JSON.stringify({ name }) });
  return { ...t, app, send, runs: () => runs };
}

const codeOf = async (res: Response) => ProblemDetails.parse(await res.json()).code;

describe('idempotency', () => {
  it('requires a key on calls with side effects', async () => {
    const { send } = thingsApp();
    const res = await send('wheel');
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe('request.idempotency_key_required');
  });

  it('runs once and replays the stored response for a retry', async () => {
    const { send, runs } = thingsApp();
    const first = await send('wheel', 'key-00000001');
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ name: 'wheel', run: 1 });
    const retry = await send('wheel', 'key-00000001');
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(await retry.json()).toEqual({ name: 'wheel', run: 1 });
    expect(runs()).toBe(1);
  });

  it('refuses the same key for a different request', async () => {
    const { send } = thingsApp();
    await send('wheel', 'key-00000002');
    const res = await send('tire', 'key-00000002');
    expect(res.status).toBe(422);
    expect(await codeOf(res)).toBe('request.idempotency_key_reused');
  });

  it('does not store failures, so a retry runs again', async () => {
    const { send, runs, tenancy } = thingsApp();
    expect((await send('conflict', 'key-00000003')).status).toBe(409);
    const crash = await send('crash', 'key-00000004');
    expect(crash.status).toBe(500);
    expect(await codeOf(crash)).toBe('api.internal');
    expect(tenancy.idempotencyKeyCount(ids.fleet)).toBe(0);
    expect((await send('conflict', 'key-00000003')).status).toBe(409);
    expect(runs()).toBe(3);
  });

  it('never sends or stores a response that breaks its contract', async () => {
    const { send, tenancy } = thingsApp();
    const res = await send('liar', 'key-00000005');
    expect(res.status).toBe(500);
    expect(await codeOf(res)).toBe('api.response_invalid');
    expect(tenancy.idempotencyKeyCount(ids.fleet)).toBe(0);
  });

  it('makes a concurrent duplicate wait for the first and replay it', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { send, runs } = thingsApp({ gate });
    const a = send('wheel', 'key-race-0001');
    await new Promise((r) => setTimeout(r, 20));
    const b = send('wheel', 'key-race-0001');
    await new Promise((r) => setTimeout(r, 20));
    open();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([201, 201]);
    expect(await rb.json()).toEqual({ name: 'wheel', run: 1 });
    expect(runs()).toBe(1);
  });

  it('checks permission before claiming a key', async () => {
    const { send, tenancy } = thingsApp();
    const res = await send('wheel', 'key-00000006', 'tech');
    expect(res.status).toBe(403);
    expect(tenancy.idempotencyKeyCount(ids.fleet)).toBe(0);
  });
});

describe('rate limits', () => {
  it('limits each user and says when to retry', async () => {
    const t = makeTestApp({ limits: { ipPerMinute: 100, userPerMinute: 2 } });
    const me = () => t.app.request('/v1/me', { headers: headers('owner') });
    expect((await me()).status).toBe(200);
    expect((await me()).status).toBe(200);
    const third = await me();
    expect(third.status).toBe(429);
    expect(await codeOf(third)).toBe('rate.limited');
    expect(third.headers.get('retry-after')).toBe('30');
    t.clock.now += 30_000;
    expect((await me()).status).toBe(200);
  });

  it('limits anonymous calls and failed sign-ins per address', async () => {
    const t = makeTestApp({ limits: { ipPerMinute: 2, userPerMinute: 100 } });
    expect((await t.app.request('/v1/meta')).status).toBe(200);
    expect((await t.app.request('/v1/me', { headers: { authorization: 'Bearer forged' } })).status).toBe(401);
    expect((await t.app.request('/v1/meta')).status).toBe(429);
    expect((await t.app.request('/v1/me', { headers: headers('owner') })).status).toBe(200); // signed-in users have their own bucket
  });

  it('applies the organization’s plan limit', async () => {
    const t = makeTestApp({ limits: { ipPerMinute: 1000, userPerMinute: 1000 } });
    const rules = { currency: 'USD', installCentsPerTire: 0, valveCentsPerTire: 0, disposalCentsPerTire: 0, mobileFeeCents: 0, taxBasisPoints: 0 };
    const body = JSON.stringify({ ruleSet: rules, samples: [{ label: 'x', tirePriceCents: 100, tireCount: 1 }] });
    const call = () => t.app.request('/v1/service-studio/rule-sets/preview', { method: 'POST', headers: headers('owner', ids.solo), body });
    for (let i = 0; i < 120; i++) expect((await call()).status).toBe(200); // Solo plan: 120 per minute
    const over = await call();
    expect(over.status).toBe(429);
    expect(ProblemDetails.parse(await over.json()).detail).toContain('organization');
  });

  it('refills over time and forgets the least recently used keys', () => {
    const limiter = createMemoryRateLimiter({ maxKeys: 2 });
    expect(limiter.take('a', 60, 0).remaining).toBe(59);
    for (let i = 0; i < 59; i++) limiter.take('a', 60, 0);
    expect(limiter.take('a', 60, 0)).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
    expect(limiter.take('a', 60, 1000).allowed).toBe(true);
    limiter.take('b', 60, 0);
    limiter.take('c', 60, 0); // evicts a
    expect(limiter.take('a', 60, 1000).remaining).toBe(59);
  });
});
