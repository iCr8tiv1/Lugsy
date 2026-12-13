import { createMemoryTenancy, type MemoryFixture } from '@lugsy/core/testing';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { memoryStorage } from '@lugsy/storage-adapter';
import { createTestDistributor, manualDistributor } from '@lugsy/distributors-adapter';
import type { IdentityVerifier } from '@lugsy/identity';
import { createApp } from '../src/app';
import type { ApiDeps } from '../src/deps';
import { createMemoryRateLimiter } from '../src/rate-limit';

export const ids = {
  owner: '0190a000-0000-7000-8000-000000000001',
  tech: '0190a000-0000-7000-8000-000000000002',
  stranger: '0190a000-0000-7000-8000-000000000003',
  ghost: '0190a000-0000-7000-8000-000000000004', // valid sign-in, no profile yet
  fleet: '0190a000-0000-7000-8000-0000000000f1',
  solo: '0190a000-0000-7000-8000-0000000000f2',
  partner: '0190a000-0000-7000-8000-0000000000f3',
  suspended: '0190a000-0000-7000-8000-0000000000f4',
};
type Who = 'owner' | 'tech' | 'stranger' | 'ghost';

/** Test tokens: "token-owner" signs in as ids.owner, and so on. Anything else is invalid. */
export const token = (who: Who) => `token-${who}`;
const identity: IdentityVerifier = {
  verify: async (t) => {
    const who = t.slice(6) as Who;
    if (!t.startsWith('token-') || !['owner', 'tech', 'stranger', 'ghost'].includes(who)) return null;
    // The owner and the stranger have verified emails; the tech's is unverified, the ghost has none.
    const emails: Record<Who, { email: string | null; emailVerified: boolean }> = {
      owner: { email: 'ola@alpha.test', emailVerified: true },
      stranger: { email: 'sam@stranger.test', emailVerified: true },
      tech: { email: 'tess@alpha.test', emailVerified: false },
      ghost: { email: null, emailVerified: false },
    };
    return { userId: ids[who], ...emails[who] };
  },
};

/** The test world. Unit tests run it in memory; database tests seed it into Postgres. */
export const fixture: MemoryFixture = {
  users: [
    { id: ids.owner, email: 'ola@alpha.test', displayName: 'Ola Owner' },
    { id: ids.tech, email: 'tess@alpha.test', displayName: 'Tess Tech' },
    { id: ids.stranger, email: 'sam@stranger.test', displayName: 'Sam Stranger' },
  ],
  organizations: [
    { id: ids.fleet, name: 'Alpha Mobile Tire', kind: 'fleet_operator', planKey: 'fleet' },
    { id: ids.solo, name: 'Bravo Solo', kind: 'solo_operator', planKey: 'solo' },
    { id: ids.partner, name: 'Charlie Partners', kind: 'partner_company', planKey: 'network_partner' },
    { id: ids.suspended, name: 'Delta Closed', kind: 'solo_operator', planKey: 'solo', status: 'suspended' },
  ],
  memberships: [
    { orgId: ids.fleet, userId: ids.owner, roleKeys: ['owner'] },
    { orgId: ids.solo, userId: ids.owner, roleKeys: ['owner'] },
    { orgId: ids.partner, userId: ids.owner, roleKeys: ['owner'] },
    { orgId: ids.suspended, userId: ids.owner, roleKeys: ['owner'] },
    { orgId: ids.fleet, userId: ids.tech, roleKeys: ['technician'] },
  ],
};

export const TEST_WEBHOOK_SECRET = 'whsec_api_test_secret_0001';

export function makeTestApp(overrides: Partial<ApiDeps> = {}) {
  const clock = { now: 1_800_000_000_000 };
  const payments = createTestPaymentsProvider({ webhookSecret: TEST_WEBHOOK_SECRET });
  const distributor = createTestDistributor({ nowMs: () => clock.now });
  const tenancy = createMemoryTenancy(fixture);
  const storage = memoryStorage({ now: () => new Date(clock.now) });
  const deps: ApiDeps = {
    identity,
    tenancy,
    payments: payments.provider,
    completeTestCard: (secret, nowMs) => payments.completeTestCard(secret, nowMs),
    distributors: { manual: manualDistributor, test: distributor.distributor },
    storage,
    rateLimiter: createMemoryRateLimiter(),
    limits: { ipPerMinute: 120, userPerMinute: 600 },
    trustProxy: false,
    now: () => clock.now,
    ...overrides,
  };
  return { app: createApp(deps), deps, tenancy, clock, payments, distributor, storage };
}

export const headers = (who?: Who, orgId?: string, extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json',
  ...(who ? { authorization: `Bearer ${token(who)}` } : {}),
  ...(orgId ? { 'lugsy-org-id': orgId } : {}),
  ...extra,
});

/**
 * A time zone where it is mid-morning (about 10:00) right now, for suites whose jobs sit a few hours either
 * side of now and must all fall on the company's today, whatever hour the suite runs. Etc/GMT-5 is UTC+5.
 */
export function midMorningZone(nowMs = Date.now()): string {
  const offset = ((10 - new Date(nowMs).getUTCHours() + 36) % 24) - 12; // hours ahead of UTC, -12..11
  return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}
