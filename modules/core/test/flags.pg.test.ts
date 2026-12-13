/**
 * Feature flags against real Postgres (ADR 0029): on for all, for listed organizations or for a stable
 * share, off for listed organizations whatever else says; members see their organizations' flags and
 * nobody else's; every change is logged; the app login cannot read or change the rules; and only the
 * workers' role can list which organizations have a flag on.
 * Needs LUGSY_TEST_DATABASE_URL: a freshly migrated database, owner login. `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgTenancy } from '../src/public';
import { seedFixture } from '../src/testing';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 4 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const user = randomUUID();
const outsider = randomUUID();
const orgs = Array.from({ length: 40 }, () => randomUUID());
const [a, b, c] = orgs as [string, string, string];
const k = (name: string) => `t_${name}_${randomUUID().slice(0, 8)}`;
const flag = { all: k('all'), listed: k('listed'), share: k('share'), denied: k('denied') };

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: user, displayName: 'Flag User' }, { id: outsider, displayName: 'Outsider' }],
    organizations: orgs.map((id, i) => ({ id, name: `Flag Co ${String(i).padStart(2, '0')}`, kind: 'fleet_operator', planKey: 'fleet' })),
    memberships: orgs.map((orgId) => ({ orgId, userId: user, roleKeys: ['owner'] })),
  });
  await owner.query(
    `insert into core.feature_flags (key, description, enabled, rollout_percent, allow_orgs, deny_orgs) values
       ($1, 'on for all', true, 0, '{}', '{}'),
       ($2, 'listed only', false, 0, array[$5::uuid], '{}'),
       ($3, 'half', false, 50, '{}', '{}'),
       ($4, 'on for all but one', true, 100, array[$6::uuid], array[$6::uuid])`,
    [flag.all, flag.listed, flag.share, flag.denied, a, b],
  );
});

const flagsOf = (orgId: string) =>
  tenancy.forOrg({ userId: user, orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return [...s.access.principal.flags].filter((f) => f.startsWith('t_')).sort();
  });

describe('feature flags', () => {
  it('follow the rules: all, listed, a share, and listed off winning over everything', async () => {
    const forA = await flagsOf(a);
    expect(forA).toEqual(expect.arrayContaining([flag.all, flag.listed, flag.denied]));
    const forB = await flagsOf(b);
    expect(forB).toContain(flag.all);
    expect(forB).not.toContain(flag.listed);
    expect(forB).not.toContain(flag.denied);
    expect(await flagsOf(c)).toContain(flag.denied);
  });

  it('put about the stated share of organizations in, the same ones every time', async () => {
    const first = await Promise.all(orgs.map(async (o) => (await flagsOf(o)).includes(flag.share)));
    const again = await Promise.all(orgs.map(async (o) => (await flagsOf(o)).includes(flag.share)));
    expect(again).toEqual(first);
    const on = first.filter(Boolean).length;
    expect(on).toBeGreaterThan(8);
    expect(on).toBeLessThan(32);
    // Growing the share keeps everyone who was already in.
    await owner.query('update core.feature_flags set rollout_percent = 90 where key = $1', [flag.share]);
    const grown = await Promise.all(orgs.map(async (o) => (await flagsOf(o)).includes(flag.share)));
    first.forEach((was, i) => was && expect(grown[i]).toBe(true));
  });

  it('show members their organizations’ flags in the list, and nobody else’s', async () => {
    const listed = await tenancy.forUser({ userId: user, correlationId: randomUUID() }, (s) => s.organizations());
    expect(listed.find((o) => o.orgId === a)?.flags).toContain(flag.listed);
    const peek = await tenancy.forUser({ userId: outsider, correlationId: randomUUID() }, (s) => s.tx.query<{ f: string[] }>('select core.flags_for_org($1) as f', [a]));
    expect(peek.rows[0]?.f).toEqual([]);
  });

  it('keep the rules out of the app’s reach and log every change', async () => {
    const read = await tenancy.forUser({ userId: user, correlationId: randomUUID() }, async (s) => {
      try {
        return (await s.tx.query('select key from core.feature_flags')).rows.length;
      } catch (e) {
        return (e as Error).message;
      }
    });
    expect(String(read)).toMatch(/permission denied/);
    await owner.query("update core.feature_flags set enabled = false where key = $1", [flag.all]);
    const log = await owner.query<{ before: { enabled: boolean }; after: { enabled: boolean } }>(
      'select before, after from core.feature_flag_changes where key = $1 order by changed_at', [flag.all],
    );
    expect(log.rows.map((r) => [r.before?.enabled ?? null, r.after.enabled])).toEqual([[null, true], [true, false]]);
    expect(await flagsOf(a)).not.toContain(flag.all);
  });

  it('tell the workers which organizations have a flag on, and nobody else', async () => {
    const asRole = async (role: string, key: string) => {
      const client = await owner.connect();
      try {
        await client.query('begin');
        await client.query(`set local role ${role}`);
        return (await client.query<{ id: string }>('select core.orgs_with_flag($1, 5000) as id', [key])).rows.map((r) => r.id);
      } catch (e) {
        return (e as Error).message;
      } finally {
        await client.query('rollback');
        client.release();
      }
    };
    expect(await asRole('lugsy_system', flag.listed)).toEqual([a]);
    const everyoneButB = await asRole('lugsy_system', flag.denied);
    expect(everyoneButB).toEqual(expect.arrayContaining([a, c]));
    expect(everyoneButB).not.toContain(b);
    // Suspended organizations are skipped.
    await owner.query("update core.organizations set status = 'suspended' where id = $1", [a]);
    expect(await asRole('lugsy_system', flag.listed)).toEqual([]);
    await owner.query("update core.organizations set status = 'active' where id = $1", [a]);
    expect(String(await asRole('lugsy_app', flag.listed))).toMatch(/permission denied/);
  });
});
