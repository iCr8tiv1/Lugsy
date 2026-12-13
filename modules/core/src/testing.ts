/**
 * In-memory Tenancy for unit tests of code that sits on top of core (the API, other modules).
 * It passes the same contract test suite as the Postgres implementation, so tests written
 * against it hold in production. Import it only from test files: @lugsy/core/testing.
 */
import type { AccessResult, IdempotencyStore, OrgScope, StoredResponse, Tenancy, Tx, UserScope } from './app/tenancy';
import { planFromRow } from './domain/entitlements';
import { permissionsFor } from './domain/principal';
import { STANDARD_PLANS, STANDARD_ROLES } from './domain/standard-access';

export interface MemoryFixture {
  users: Array<{ id: string; email?: string | null; displayName: string }>;
  organizations: Array<{ id: string; name: string; kind: string; planKey: string; status?: 'active' | 'suspended' | 'closed' }>;
  memberships: Array<{ orgId: string; userId: string; roleKeys: string[]; status?: 'invited' | 'active' | 'suspended' | 'removed'; unitId?: string | null }>;
  /** Organization-specific roles. Standard roles and plans are always present. */
  roles?: Array<{ orgId: string; key: string; permissions: string[] }>;
  /** Feature flags on per organization (ADR 0029): flag key to the organizations it is on for, or 'all'. */
  flags?: Record<string, string[] | 'all'>;
}

const noSql: Tx = {
  query: () => Promise.reject(new Error('The in-memory tenancy runs no SQL. Test SQL against Postgres (pnpm db:test).')),
};

export function createMemoryTenancy(fixture: MemoryFixture): Tenancy & { idempotencyKeyCount(orgId: string): number } {
  const roles = [...STANDARD_ROLES.map((r) => ({ orgId: null as string | null, key: r.key, permissions: [...r.permissions] })), ...(fixture.roles ?? [])];
  const plans = new Map(STANDARD_PLANS.map((p) => [p.key, p.entitlements]));
  const committed = new Map<string, { hash: string; response: StoredResponse }>();
  const inFlight = new Map<string, Promise<void>>();
  const id = (orgId: string, key: string) => `${orgId}\u0000${key}`;
  const flagsFor = (orgId: string) =>
    Object.entries(fixture.flags ?? {})
      .filter(([, on]) => on === 'all' || on.includes(orgId))
      .map(([key]) => key)
      .sort();

  const accessFor = (userId: string, orgId: string): AccessResult => {
    const org = fixture.organizations.find((o) => o.id === orgId);
    const m = fixture.memberships.find((x) => x.orgId === orgId && x.userId === userId);
    if (!org || !m || (m.status ?? 'active') !== 'active') return { ok: false, reason: 'not_member' };
    if ((org.status ?? 'active') !== 'active') return { ok: false, reason: 'org_inactive' };
    const visibleRoles = roles.filter((r) => r.orgId === null || r.orgId === orgId);
    return {
      ok: true,
      principal: {
        userId,
        orgId,
        orgKind: org.kind,
        unitId: m.unitId ?? null,
        roleKeys: m.roleKeys,
        permissions: permissionsFor(m.roleKeys, visibleRoles),
        plan: planFromRow(org.planKey, plans.get(org.planKey)),
        flags: new Set(flagsFor(orgId)),
      },
    };
  };

  return {
    ready: () => Promise.resolve(),
    forSystem: async (_ctx, fn) => fn(noSql),
    forPublic: async (_ctx, fn) => fn(noSql),
    async forUser(ctx, fn) {
      const scope: UserScope = {
        tx: noSql,
        profile: async () => {
          const u = fixture.users.find((x) => x.id === ctx.userId);
          return u ? { id: u.id, email: u.email ?? null, displayName: u.displayName } : null;
        },
        organizations: async () =>
          fixture.memberships
            .filter((m) => m.userId === ctx.userId && (m.status ?? 'active') === 'active')
            .flatMap((m) => {
              const o = fixture.organizations.find((x) => x.id === m.orgId && (x.status ?? 'active') === 'active');
              return o ? [{ orgId: o.id, name: o.name, kind: o.kind, roleKeys: m.roleKeys, planKey: o.planKey, timeZone: 'America/New_York', currency: 'USD', flags: flagsFor(o.id) }] : [];
            })
            .sort((a, b) => a.name.localeCompare(b.name) || a.orgId.localeCompare(b.orgId)),
      };
      return fn(scope);
    },

    async forOrg(ctx, fn) {
      // Claims made in this transaction: staged until commit, dropped on rollback.
      const staged = new Map<string, { hash: string; response: StoredResponse | null; release: () => void }>();
      const idempotency: IdempotencyStore = {
        async claim(key, requestHash) {
          const k = id(ctx.orgId, key);
          for (;;) {
            const done = committed.get(k);
            if (done) return done.hash === requestHash ? { kind: 'replay', response: done.response } : { kind: 'mismatch' };
            const waiting = inFlight.get(k);
            if (!waiting) break;
            await waiting; // like Postgres blocking on the unique key until the other transaction ends
          }
          let release!: () => void;
          inFlight.set(k, new Promise<void>((r) => (release = r)));
          staged.set(k, { hash: requestHash, response: null, release });
          return { kind: 'new' };
        },
        async record(key, response) {
          const s = staged.get(id(ctx.orgId, key));
          if (s) s.response = structuredClone(response);
        },
      };
      const scope: OrgScope = { tx: noSql, access: accessFor(ctx.userId, ctx.orgId), idempotency };
      const finish = (commit: boolean) => {
        for (const [k, s] of staged) {
          if (commit && s.response) committed.set(k, { hash: s.hash, response: s.response });
          inFlight.delete(k);
          s.release();
        }
      };
      try {
        const out = await fn(scope);
        finish(true);
        return out;
      } catch (e) {
        finish(false);
        throw e;
      }
    },

    idempotencyKeyCount: (orgId) => [...committed.keys()].filter((k) => k.startsWith(`${orgId}\u0000`)).length,
  };
}

/** The slice of a pg.Pool the seeding helper needs. */
export interface QueryablePool {
  query(text: string, values?: readonly unknown[]): Promise<unknown>;
}

/**
 * Writes a fixture into Postgres as the database owner (tests only), so database tests start from
 * the same worlds the in-memory tenancy uses. Plans and standard roles come from the migrations.
 */
export async function seedFixture(owner: QueryablePool, f: MemoryFixture): Promise<void> {
  await owner.query("insert into core.cells (key, region) values ('test-cell', 'test') on conflict do nothing");
  // Users are global and suites share a database, so another suite may have added the same test user.
  for (const u of f.users) {
    await owner.query('insert into core.users (id, email, display_name) values ($1, $2, $3) on conflict (id) do nothing', [u.id, u.email ?? null, u.displayName]);
  }
  for (const o of f.organizations) {
    await owner.query(
      `insert into core.organizations (id, kind, name, plan_id, cell_key, status)
       values ($1, $2, $3, (select id from core.plans where key = $4), 'test-cell', $5)`,
      [o.id, o.kind, o.name, o.planKey, o.status ?? 'active'],
    );
  }
  for (const m of f.memberships) {
    await owner.query('insert into core.memberships (org_id, user_id, role_keys, status) values ($1, $2, $3, $4)', [
      m.orgId,
      m.userId,
      m.roleKeys,
      m.status ?? 'active',
    ]);
  }
  for (const r of f.roles ?? []) {
    await owner.query('insert into core.roles (org_id, key, name, permissions) values ($1, $2, $2, $3)', [r.orgId, r.key, r.permissions]);
  }
}
