/**
 * One behaviour, two implementations. The in-memory tenancy (unit tests) and the Postgres tenancy
 * (database CI job) both run this suite, so the fake cannot drift from production.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Tenancy } from '../src/public';
import type { MemoryFixture } from '../src/testing';

export type MakeTenancy = (fixture: MemoryFixture) => Promise<Tenancy>;

function world() {
  const ids = { owner: randomUUID(), tech: randomUUID(), outsider: randomUUID(), orgA: randomUUID(), orgB: randomUUID(), orgOff: randomUUID() };
  const fixture: MemoryFixture = {
    users: [
      { id: ids.owner, email: `owner-${ids.owner}@example.test`, displayName: 'Ola Owner' },
      { id: ids.tech, email: null, displayName: 'Tess Tech' },
      { id: ids.outsider, email: `out-${ids.outsider}@example.test`, displayName: 'Otto Outsider' },
    ],
    organizations: [
      { id: ids.orgA, name: 'Alpha Mobile Tire', kind: 'fleet_operator', planKey: 'fleet' },
      { id: ids.orgB, name: 'Bravo Tire Co', kind: 'solo_operator', planKey: 'solo' },
      { id: ids.orgOff, name: 'Closed Down LLC', kind: 'solo_operator', planKey: 'solo', status: 'suspended' },
    ],
    memberships: [
      { orgId: ids.orgA, userId: ids.owner, roleKeys: ['owner'] },
      { orgId: ids.orgB, userId: ids.owner, roleKeys: ['owner'] },
      { orgId: ids.orgOff, userId: ids.owner, roleKeys: ['owner'] },
      { orgId: ids.orgA, userId: ids.tech, roleKeys: ['technician'] },
      { orgId: ids.orgB, userId: ids.tech, roleKeys: ['technician'], status: 'suspended' },
    ],
    // Alpha's own "technician" role replaces the standard one inside Alpha only.
    roles: [{ orgId: ids.orgA, key: 'technician', permissions: ['jobs.read', 'jobs.work', 'pricing.preview'] }],
  };
  return { ids, fixture };
}

const ctx = (userId: string, orgId: string) => ({ userId, orgId, correlationId: randomUUID() });

export function tenancyContract(name: string, make: MakeTenancy) {
  describe(`tenancy contract: ${name}`, () => {
    it('loads a member’s permissions and plan', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      const access = await t.forOrg(ctx(ids.owner, ids.orgA), async (s) => s.access);
      expect(access.ok).toBe(true);
      if (!access.ok) return;
      expect(access.principal.orgKind).toBe('fleet_operator');
      expect(access.principal.permissions.has('pricing.publish')).toBe(true);
      expect(access.principal.plan.key).toBe('fleet');
      expect(access.principal.plan.features).toContain('dispatch_board');
      expect(access.principal.plan.limits.apiRequestsPerMinute).toBe(600);
    });

    it('lets an organization’s own role replace the standard role with the same key', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      const access = await t.forOrg(ctx(ids.tech, ids.orgA), async (s) => s.access);
      expect(access.ok && [...access.principal.permissions].sort()).toEqual(['jobs.read', 'jobs.work', 'pricing.preview']);
    });

    it('treats non-members, suspended members and unknown organizations alike', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      expect(await t.forOrg(ctx(ids.outsider, ids.orgA), async (s) => s.access)).toEqual({ ok: false, reason: 'not_member' });
      expect(await t.forOrg(ctx(ids.tech, ids.orgB), async (s) => s.access)).toEqual({ ok: false, reason: 'not_member' });
      expect(await t.forOrg(ctx(ids.owner, randomUUID()), async (s) => s.access)).toEqual({ ok: false, reason: 'not_member' });
    });

    it('reports a suspended organization to its members', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      expect(await t.forOrg(ctx(ids.owner, ids.orgOff), async (s) => s.access)).toEqual({ ok: false, reason: 'org_inactive' });
    });

    it('shows a user only their own profile and active organizations', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      const me = await t.forUser({ userId: ids.owner, correlationId: randomUUID() }, async (s) => ({ p: await s.profile(), o: await s.organizations() }));
      expect(me.p).toEqual({ id: ids.owner, email: `owner-${ids.owner}@example.test`, displayName: 'Ola Owner' });
      expect(me.o.map((o) => o.name)).toEqual(['Alpha Mobile Tire', 'Bravo Tire Co']);
      expect(me.o[0]).toMatchObject({ orgId: ids.orgA, kind: 'fleet_operator', roleKeys: ['owner'] });

      const tech = await t.forUser({ userId: ids.tech, correlationId: randomUUID() }, (s) => s.organizations());
      expect(tech.map((o) => o.orgId)).toEqual([ids.orgA]);
      expect(await t.forUser({ userId: randomUUID(), correlationId: randomUUID() }, (s) => s.profile())).toBeNull();
    });

    it('runs system work for one organization and returns its result', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      expect(await t.forSystem({ orgId: ids.orgA, correlationId: randomUUID() }, async () => 'done')).toBe('done');
      expect(await t.forPublic({ correlationId: randomUUID() }, async () => 'public')).toBe('public');
    });

    it('stores a response once and replays it for the same key and request', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      const first = await t.forOrg(ctx(ids.owner, ids.orgA), async (s) => {
        const c = await s.idempotency.claim('key-0001', 'hash-a');
        if (c.kind === 'new') await s.idempotency.record('key-0001', { status: 201, body: { id: 'x1' } });
        return c;
      });
      expect(first).toEqual({ kind: 'new' });
      const again = await t.forOrg(ctx(ids.owner, ids.orgA), (s) => s.idempotency.claim('key-0001', 'hash-a'));
      expect(again).toEqual({ kind: 'replay', response: { status: 201, body: { id: 'x1' } } });
      const other = await t.forOrg(ctx(ids.owner, ids.orgA), (s) => s.idempotency.claim('key-0001', 'hash-b'));
      expect(other).toEqual({ kind: 'mismatch' });
    });

    it('forgets a claim when the work fails, so a retry runs again', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      await expect(
        t.forOrg(ctx(ids.owner, ids.orgA), async (s) => {
          await s.idempotency.claim('key-fail', 'h');
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await t.forOrg(ctx(ids.owner, ids.orgA), (s) => s.idempotency.claim('key-fail', 'h'))).toEqual({ kind: 'new' });
    });

    it('scopes keys to the organization', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      await t.forOrg(ctx(ids.owner, ids.orgA), async (s) => {
        await s.idempotency.claim('shared-key', 'h');
        await s.idempotency.record('shared-key', { status: 200, body: 1 });
      });
      expect(await t.forOrg(ctx(ids.owner, ids.orgB), (s) => s.idempotency.claim('shared-key', 'h'))).toEqual({ kind: 'new' });
    });

    it('makes a concurrent duplicate wait, then replay the first response', async () => {
      const { ids, fixture } = world();
      const t = await make(fixture);
      let runs = 0;
      let enter!: () => void;
      const firstInside = new Promise<void>((r) => (enter = r));
      let finish!: () => void;
      const gate = new Promise<void>((r) => (finish = r));
      const attempt = (wait: boolean) =>
        t.forOrg(ctx(ids.owner, ids.orgA), async (s) => {
          const c = await s.idempotency.claim('key-race', 'h');
          if (c.kind !== 'new') return c;
          runs += 1;
          enter();
          if (wait) await gate;
          await s.idempotency.record('key-race', { status: 201, body: { run: runs } });
          return c;
        });
      const a = attempt(true);
      await firstInside;
      const b = attempt(false);
      await new Promise((r) => setTimeout(r, 150)); // b is now blocked on the key
      finish();
      const [ra, rb] = await Promise.all([a, b]);
      expect(runs).toBe(1);
      expect(ra).toEqual({ kind: 'new' });
      expect(rb).toEqual({ kind: 'replay', response: { status: 201, body: { run: 1 } } });
    });
  });
}
