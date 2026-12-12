import { describe, expect, it } from 'vitest';
import { createClient, LugsyApiError } from '@lugsy/sdk';
import { app } from '../src/app';


const client = createClient({ baseUrl: 'http://lugsy.test', fetch: (req) => Promise.resolve(app.fetch(req)) });
const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };

describe('sdk', () => {
  it('calls an endpoint with typed input and gets typed output', async () => {
    const out = await client.call('previewRuleSet', {
      body: { ruleSet: rules, samples: [{ label: 'Value pair', tirePriceCents: 11200, tireCount: 2 }] },
    });
    const total: number = out.results[0]!.totalCents; // typed from the contract
    expect(total).toBe(35138); // 2×$112 + install, valves, disposal, mobile fee + 7% tax on tires and valves
  });

  it('reads meta without a body', async () => {
    expect((await client.call('getMeta', {})).api).toBe('lugsy');
  });

  it('throws LugsyApiError with the problem code on contract violations', async () => {
    await expect(client.call('previewRuleSet', { body: { ruleSet: rules, samples: [] } })).rejects.toSatisfy(
      (e: unknown) => e instanceof LugsyApiError && e.status === 422 && e.code === 'request.invalid',
    );
  });

  it('rejects wrong input shapes at compile time', () => {
    // @ts-expect-error: tireCount must be a number
    const bad = { body: { ruleSet: rules, samples: [{ label: 'x', tirePriceCents: 1, tireCount: 'four' }] } } satisfies Parameters<typeof client.call<'previewRuleSet'>>[1];
    // @ts-expect-error: getMeta takes no body
    const bad2 = { body: {} } satisfies Parameters<typeof client.call<'getMeta'>>[1];
    expect([bad, bad2]).toHaveLength(2);
  });
});
