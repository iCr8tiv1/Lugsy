import { describe, expect, it } from 'vitest';
import { createClient, LugsyApiError } from '@lugsy/sdk';
import { ids, makeTestApp, token } from './harness';

const { app } = makeTestApp();
const signedIn = createClient({ baseUrl: 'http://lugsy.test', fetch: (req) => Promise.resolve(app.fetch(req)), getToken: () => token('owner') });
const fleet = signedIn.withOrg(ids.fleet);
const anonymous = createClient({ baseUrl: 'http://lugsy.test', fetch: (req) => Promise.resolve(app.fetch(req)) });
const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };

describe('sdk', () => {
  it('calls an org endpoint with typed input and gets typed output', async () => {
    const out = await fleet.call('previewRuleSet', {
      body: { ruleSet: rules, samples: [{ label: 'Value pair', tirePriceCents: 11200, tireCount: 2 }] },
    });
    const total: number = out.results[0]!.totalCents; // typed from the contract
    expect(total).toBe(35138); // 2×$112 + install, valves, disposal, mobile fee + 7% tax on tires and valves
  });

  it('reads the signed-in user and picks an organization from it', async () => {
    const me = await signedIn.call('getMe', {});
    expect(me.organizations.find((o) => o.kind === 'fleet_operator')?.id).toBe(ids.fleet);
  });

  it('reads meta without signing in', async () => {
    expect((await anonymous.call('getMeta', {})).api).toBe('lugsy');
  });

  it('throws LugsyApiError with the problem code', async () => {
    await expect(fleet.call('previewRuleSet', { body: { ruleSet: rules, samples: [] } })).rejects.toSatisfy(
      (e: unknown) => e instanceof LugsyApiError && e.status === 422 && e.code === 'request.invalid',
    );
    await expect(signedIn.call('previewRuleSet', { body: { ruleSet: rules, samples: [{ label: 'x', tirePriceCents: 1, tireCount: 1 }] } })).rejects.toSatisfy(
      (e: unknown) => e instanceof LugsyApiError && e.code === 'request.org_required',
    );
    await expect(anonymous.call('getMe', {})).rejects.toSatisfy((e: unknown) => e instanceof LugsyApiError && e.status === 401);
  });

  it('rejects wrong input shapes at compile time', () => {
    // @ts-expect-error: tireCount must be a number
    const bad = { body: { ruleSet: rules, samples: [{ label: 'x', tirePriceCents: 1, tireCount: 'four' }] } } satisfies Parameters<typeof fleet.call<'previewRuleSet'>>[1];
    // @ts-expect-error: getMeta takes no body
    const bad2 = { body: {} } satisfies Parameters<typeof fleet.call<'getMeta'>>[1];
    expect([bad, bad2]).toHaveLength(2);
  });
});
