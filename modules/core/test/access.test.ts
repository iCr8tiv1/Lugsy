import { describe, expect, it } from 'vitest';
import { FEATURES, PERMISSIONS } from '@lugsy/contracts';
import { authorize, planFromRow, STANDARD_PLANS, STANDARD_ROLES, type Principal } from '../src/public';

const principal = (permissions: string[], planKey = 'solo', flags: string[] = []): Principal => ({
  userId: '0190a000-0000-7000-8000-000000000001',
  orgId: '0190a000-0000-7000-8000-000000000002',
  orgKind: 'solo_operator',
  unitId: null,
  roleKeys: ['x'],
  permissions: new Set(permissions),
  plan: planFromRow(planKey, STANDARD_PLANS.find((p) => p.key === planKey)?.entitlements),
  flags: new Set(flags),
});

describe('authorize', () => {
  it('refuses an endpoint whose feature flag is off for the organization, after permission and plan', () => {
    expect(authorize(principal(['intel.read']), 'intel.read', null, 'intel_suggestions')).toMatchObject({ code: 'flag.off', status: 403 });
    expect(authorize(principal(['intel.read'], 'solo', ['intel_suggestions']), 'intel.read', null, 'intel_suggestions')).toBeNull();
    // Permission is checked first, so a flag never tells an outsider more than "not allowed".
    expect(authorize(principal([], 'solo', ['intel_suggestions']), 'intel.read', null, 'intel_suggestions')).toMatchObject({ code: 'auth.permission_denied' });
  });


  it('allows a member with the permission on a plan with the feature', () => {
    expect(authorize(principal(['pricing.preview']), 'pricing.preview', 'service_studio')).toBeNull();
  });
  it('names the missing permission', () => {
    expect(authorize(principal(['jobs.read']), 'pricing.preview', null)).toMatchObject({ code: 'auth.permission_denied', detail: expect.stringContaining('pricing.preview') });
  });
  it('names the missing plan feature', () => {
    expect(authorize(principal(['dispatch.view']), 'dispatch.view', 'dispatch_board')).toMatchObject({ code: 'plan.feature_unavailable', status: 403 });
  });
});

describe('plans and roles', () => {
  it('refuses a malformed plan instead of guessing', () => {
    expect(() => planFromRow('broken', { features: ['teleport'], limits: { max_vans: 1, max_seats: 1, api_rpm: 1 } })).toThrow();
    expect(() => planFromRow('broken', {})).toThrow();
  });
  it('gives the owner every permission and every plan a valid shape', () => {
    expect([...(STANDARD_ROLES.find((r) => r.key === 'owner')?.permissions ?? [])].sort()).toEqual([...PERMISSIONS].sort());
    for (const p of STANDARD_PLANS) expect(() => planFromRow(p.key, p.entitlements)).not.toThrow();
    expect([...(STANDARD_PLANS.find((p) => p.key === 'enterprise')?.entitlements.features ?? [])].sort()).toEqual([...FEATURES].sort());
  });
  it('keeps the technician away from pricing and refunds', () => {
    const tech = STANDARD_ROLES.find((r) => r.key === 'technician')?.permissions ?? [];
    expect(tech).not.toContain('pricing.publish');
    expect(tech).not.toContain('money.refund');
  });
});
