import { describe, expect, it } from 'vitest';
import { entitled, requestContextSql, type Plan } from '../src/public';

const solo: Plan = { key: 'solo', features: [], limits: { maxVans: 1, maxSeats: 2, apiRequestsPerMinute: 60 } };
const enterprise: Plan = {
  key: 'enterprise',
  features: ['dispatch_board', 'org_units', 'custom_roles', 'sso', 'api_keys', 'webhooks'],
  limits: { maxVans: 10000, maxSeats: 100000, apiRequestsPerMinute: 60000 },
};

describe('entitlements', () => {
  it('turns features on by plan, not by name', () => {
    expect(entitled(solo, 'sso')).toBe(false);
    expect(entitled(enterprise, 'sso')).toBe(true);
  });
});

describe('request context', () => {
  it('sets org and user as transaction-local settings', () => {
    const q = requestContextSql({ orgId: '0000000a-0000-7000-8000-000000000000', userId: null, correlationId: 'x' });
    expect(q.text).toContain("set_config('app.org_id', $1, true)");
    expect(q.values).toEqual(['0000000a-0000-7000-8000-000000000000', '', '']);
  });
  it('leaves the organization empty in a user-only context', () => {
    expect(requestContextSql({ orgId: null, userId: '0000000b-0000-7000-8000-000000000000', correlationId: 'x' }).values).toEqual(['', '0000000b-0000-7000-8000-000000000000', '']);
  });
  it('records a UUID correlation id for the transaction’s events', () => {
    const cid = '0000000c-0000-7000-8000-000000000000';
    expect(requestContextSql({ orgId: null, userId: null, correlationId: cid }).values[2]).toBe(cid);
  });
  it('refuses anything that is not a UUID', () => {
    expect(() => requestContextSql({ orgId: "x'; drop table jobs.jobs; --", userId: null, correlationId: 'x' })).toThrow();
  });
});
