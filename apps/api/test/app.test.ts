import { describe, expect, it } from 'vitest';
import { Me, ApiMeta, PreviewRuleSetResponse, ProblemDetails } from '@lugsy/contracts';
import { createMemoryTenancy } from '@lugsy/core/testing';
import { MyAccess } from '@lugsy/contracts';
import { fixture, headers, ids, makeTestApp } from './harness';

const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };
const previewBody = { ruleSet: rules, samples: [{ label: 'Touring set of four', tirePriceCents: 14800, tireCount: 4 }] };
const PREVIEW = '/v1/service-studio/rule-sets/preview';

const { app } = makeTestApp();
const post = (path: string, body: unknown, h: Record<string, string>) => app.request(path, { method: 'POST', headers: h, body: JSON.stringify(body) });
const problemOf = async (res: Response) => ProblemDetails.parse(await res.json());

describe('public endpoints', () => {
  it('reports health', async () => {
    expect(await (await app.request('/health')).json()).toEqual({ status: 'ok' });
  });

  it('reports the running release on /health when it is known', async () => {
    const { app: released } = makeTestApp({ release: 'c0170c960400' });
    expect(await (await released.request('/health')).json()).toEqual({ status: 'ok', release: 'c0170c960400' });
  });

  it('answers browser apps only from the allowed origins', async () => {
    const { app: web } = makeTestApp({ corsOrigins: ['https://tech.lugsy.app'] });
    const preflight = (origin: string) =>
      web.request('/v1/tech/day?date=2026-12-14', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,lugsy-org-id' } });
    const ok = await preflight('https://tech.lugsy.app');
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://tech.lugsy.app');
    expect(ok.headers.get('access-control-allow-headers')).toContain('idempotency-key');
    expect(ok.headers.get('access-control-allow-credentials')).toBeNull();
    expect((await preflight('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull();
    const get = await web.request('/v1/meta', { headers: { origin: 'https://tech.lugsy.app' } });
    expect(get.headers.get('access-control-allow-origin')).toBe('https://tech.lugsy.app');
    expect(get.headers.get('access-control-expose-headers')).toContain('x-request-id');
    // With no origins set, nothing is added.
    expect((await app.request('/v1/meta', { headers: { origin: 'https://tech.lugsy.app' } })).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('tells any member what they may do in the organization, with its flags', async () => {
    const { app: flagged } = makeTestApp({ tenancy: createMemoryTenancy({ ...fixture, flags: { console: [ids.fleet], intel_suggestions: [ids.solo] } }) });
    const access = async (who: 'owner' | 'tech', org: string) => {
      const res = await flagged.request('/v1/me/access', { headers: headers(who, org) });
      expect(res.status).toBe(200);
      return MyAccess.parse(await res.json());
    };
    const tech = await access('tech', ids.fleet);
    expect(tech).toMatchObject({ orgId: ids.fleet, roles: ['technician'], flags: ['console'] });
    expect(tech.permissions).toEqual(expect.arrayContaining(['jobs.read', 'jobs.work']));
    expect(tech.permissions).not.toContain('customers.read');
    const owner = await access('owner', ids.fleet);
    expect(owner.permissions).toContain('members.manage');
    expect(owner.features).toContain('dispatch_board');
    expect((await access('owner', ids.solo)).flags).toEqual(['intel_suggestions']);
    // Not a member: refused like any organization endpoint.
    expect((await flagged.request('/v1/me/access', { headers: headers('stranger', ids.fleet) })).status).toBe(403);
    // The list of organizations carries each one's flags.
    const me = await (await flagged.request('/v1/me', { headers: headers('owner') })).json() as { organizations: Array<{ id: string; flags: string[] }> };
    expect(me.organizations.find((o) => o.id === ids.fleet)?.flags).toEqual(['console']);
  });

  it('says whether it can do its work on /health/ready, separately from /health', async () => {
    let dbUp = true;
    const { app: checked } = makeTestApp({ readiness: { database: async () => dbUp, storage: async () => true } });
    expect(await (await checked.request('/health/ready')).json()).toEqual({ status: 'ready', checks: { database: 'ok', storage: 'ok' } });
    dbUp = false;
    const down = await checked.request('/health/ready');
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ status: 'unavailable', checks: { database: 'down', storage: 'ok' } });
    expect((await checked.request('/health')).status).toBe(200);
    const { app: hung } = makeTestApp({ readiness: { database: () => new Promise(() => undefined) } });
    expect((await hung.request('/health/ready')).status).toBe(503);
  });

  it('serves /v1/meta without sign-in, with a request id and rate-limit headers', async () => {
    const res = await app.request('/v1/meta');
    expect(res.status).toBe(200);
    expect(ApiMeta.parse(await res.json()).version).toBe('v1');
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('ratelimit-limit')).toBe('120');
  });

  it('echoes a caller’s UUID request id and puts it in problem details', async () => {
    const rid = '0190a000-0000-7000-8000-00000000abcd';
    const res = await app.request('/v1/me', { headers: { 'x-request-id': rid } });
    expect(res.headers.get('x-request-id')).toBe(rid);
    expect((await problemOf(res)).correlationId).toBe(rid);
  });

  it('returns RFC 9457 problem details for unknown routes', async () => {
    const res = await app.request('/v1/nope');
    expect(res.status).toBe(404);
    expect((await problemOf(res)).code).toBe('api.not_found');
  });
});

describe('sign-in', () => {
  it('asks for sign-in when there is no token', async () => {
    const res = await app.request('/v1/me');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect((await problemOf(res)).code).toBe('auth.required');
  });

  it('rejects an invalid token', async () => {
    const res = await app.request('/v1/me', { headers: { authorization: 'Bearer forged' } });
    expect(res.status).toBe(401);
    expect((await problemOf(res)).code).toBe('auth.invalid');
  });

  it('answers 503, not 401, when the identity provider is unreachable', async () => {
    const { IdentityUnavailableError } = await import('@lugsy/identity');
    const down = makeTestApp({ identity: { verify: () => Promise.reject(new IdentityUnavailableError(new Error('ECONNREFUSED'))) } });
    const res = await down.app.request('/v1/me', { headers: headers('owner') });
    expect(res.status).toBe(503);
    expect((await problemOf(res)).code).toBe('auth.unavailable');
  });
});

describe('/v1/me', () => {
  it('returns the user and their active organizations', async () => {
    const res = await app.request('/v1/me', { headers: headers('owner') });
    expect(res.status).toBe(200);
    const me = Me.parse(await res.json());
    expect(me.user).toEqual({ id: ids.owner, email: 'ola@alpha.test', displayName: 'Ola Owner' });
    expect(me.organizations.map((o) => o.name)).toEqual(['Alpha Mobile Tire', 'Bravo Solo', 'Charlie Partners']);
  });

  it('explains a sign-in that has no profile yet', async () => {
    const res = await app.request('/v1/me', { headers: headers('ghost') });
    expect(res.status).toBe(403);
    expect((await problemOf(res)).code).toBe('auth.no_profile');
  });
});

describe('organization access', () => {
  it('lets an owner preview prices in their organization', async () => {
    const res = await post(PREVIEW, previewBody, headers('owner', ids.fleet));
    expect(res.status).toBe(200);
    expect(PreviewRuleSetResponse.parse(await res.json()).results[0]?.totalCents).toBe(82784);
  });

  it('requires the organization header', async () => {
    const res = await post(PREVIEW, previewBody, headers('owner'));
    expect(res.status).toBe(400);
    expect((await problemOf(res)).code).toBe('request.org_required');
    const bad = await post(PREVIEW, previewBody, headers('owner', 'alpha'));
    expect((await problemOf(bad)).code).toBe('request.org_invalid');
  });

  it('refuses a user who is not a member', async () => {
    const res = await post(PREVIEW, previewBody, headers('stranger', ids.fleet));
    expect(res.status).toBe(403);
    expect((await problemOf(res)).code).toBe('auth.not_member');
  });

  it('refuses a member without the permission and names it', async () => {
    const res = await post(PREVIEW, previewBody, headers('tech', ids.fleet));
    expect(res.status).toBe(403);
    const p = await problemOf(res);
    expect(p.code).toBe('auth.permission_denied');
    expect(p.detail).toContain('pricing.preview');
  });

  it('refuses a suspended organization', async () => {
    const res = await post(PREVIEW, previewBody, headers('owner', ids.suspended));
    expect((await problemOf(res)).code).toBe('org.inactive');
  });

  it('rejects a body that breaks the contract with 422 problem details', async () => {
    const res = await post(PREVIEW, { ruleSet: { ...rules, mobileFeeCents: 29.5 }, samples: [] }, headers('owner', ids.fleet));
    expect(res.status).toBe(422);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const p = await problemOf(res);
    expect(p.code).toBe('request.invalid');
    expect(p.detail).toContain('body.ruleSet.mobileFeeCents');
  });

  it('rejects bodies over 1 MB', async () => {
    const res = await post(PREVIEW, { pad: 'x'.repeat(1024 * 1024) }, headers('owner', ids.fleet));
    expect(res.status).toBe(413);
  });
});

describe('payment webhook', () => {
  const post = (app: ReturnType<typeof makeTestApp>['app'], body: string, extra: Record<string, string>) =>
    app.request('/webhooks/payments', { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body });

  it('refuses a delivery without a valid, fresh signature, with no sign-in asked for', async () => {
    const { app, payments, clock } = makeTestApp();
    const hook = payments.paymentWebhook('test_pi_unknown', 'succeeded', clock.now);
    expect((await post(app, hook.rawBody, {})).status).toBe(400);
    expect((await post(app, hook.rawBody, { 'stripe-signature': 't=1,v1=00' })).status).toBe(400);
    clock.now += 6 * 60_000;
    const stale = await post(app, hook.rawBody, hook.headers);
    expect([stale.status, ProblemDetails.parse(await stale.json()).code]).toEqual([400, 'webhook.invalid_signature']);
  });

  it('acknowledges events LUGSY does not act on, and events that name no organization', async () => {
    const { app, payments, clock } = makeTestApp();
    const unknown = payments.paymentWebhook('test_pi_nobody', 'succeeded', clock.now); // never created here, so no org in its metadata
    expect(await (await post(app, unknown.rawBody, unknown.headers)).json()).toEqual({ received: true, result: 'no_organization' });
  });
});

describe('online booking limits', () => {
  it('limits how many bookings one address can start per minute, before touching the database', async () => {
    const { app } = makeTestApp({ limits: { ipPerMinute: 1000, userPerMinute: 1000, bookingsPerMinute: 2 } });
    const start = (i: number) =>
      app.request('/v1/public/booking/some-shop/bookings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': `limit-key-${i}0000`, 'x-forwarded-for': '203.0.113.9' },
        body: JSON.stringify({
          offerId: '0190a000-0000-7000-8000-00000000aaaa',
          tireCount: 4,
          vehicle: { make: 'Ford', model: 'Focus', tireSize: '205/55R16' },
          location: { address: { line1: '1 Main St', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 },
          window: { start: '2027-02-01T13:00:00.000Z', end: '2027-02-01T15:00:00.000Z' },
          contact: { name: 'Lim Ited', phone: '+16175550100' },
          quotedTotalCents: 50000,
        }),
      });
    await start(1);
    await start(2);
    const third = await start(3);
    expect([third.status, ProblemDetails.parse(await third.json()).code]).toEqual([429, 'booking.too_many']);
  });
});

describe('company sign-up', () => {
  it('asks for a profile before creating a company', async () => {
    const { app } = makeTestApp();
    const res = await app.request('/v1/organizations', {
      method: 'POST',
      headers: { ...headers('ghost'), 'idempotency-key': 'ghost-signup-01' },
      body: JSON.stringify({ name: 'Ghost Tires', kind: 'solo_operator', timeZone: 'America/New_York' }),
    });
    expect([res.status, ProblemDetails.parse(await res.json()).code]).toEqual([403, 'auth.no_profile']);
  });
});
