import { describe, expect, it } from 'vitest';
import { ProblemDetails } from '@lugsy/contracts';
import { app } from '../src/app';

describe('api', () => {
  it('reports health', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('returns RFC 9457 problem details for unknown routes', async () => {
    const res = await app.request('/v1/nope');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(ProblemDetails.parse(await res.json()).code).toBe('api.not_found');
  });
});
