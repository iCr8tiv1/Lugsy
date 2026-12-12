import { describe, expect, it } from 'vitest';
import { ApiMeta, PreviewRuleSetResponse, ProblemDetails } from '@lugsy/contracts';
import { app } from '../src/app';

const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };
const post = (path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('api', () => {
  it('reports health', async () => {
    const res = await app.request('/health');
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('serves /v1/meta matching its contract', async () => {
    const res = await app.request('/v1/meta');
    expect(res.status).toBe(200);
    expect(ApiMeta.parse(await res.json()).version).toBe('v1');
  });

  it('previews a draft rule set and matches the response contract', async () => {
    const res = await post('/v1/service-studio/rule-sets/preview', {
      ruleSet: rules,
      samples: [{ label: 'Touring set of four', tirePriceCents: 14800, tireCount: 4 }],
    });
    expect(res.status).toBe(200);
    expect(PreviewRuleSetResponse.parse(await res.json()).results[0]?.totalCents).toBe(82784);
  });

  it('rejects a body that breaks the contract with 422 problem details', async () => {
    const res = await post('/v1/service-studio/rule-sets/preview', { ruleSet: { ...rules, mobileFeeCents: 29.5 }, samples: [] });
    expect(res.status).toBe(422);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const p = ProblemDetails.parse(await res.json());
    expect(p.code).toBe('request.invalid');
    expect(p.detail).toContain('body.ruleSet.mobileFeeCents');
  });

  it('returns RFC 9457 problem details for unknown routes', async () => {
    const res = await app.request('/v1/nope');
    expect(res.status).toBe(404);
    expect(ProblemDetails.parse(await res.json()).code).toBe('api.not_found');
  });
});
