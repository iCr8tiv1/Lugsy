/**
 * Runs the tenancy contract against real Postgres, plus checks only a database can answer.
 * Needs LUGSY_TEST_DATABASE_URL: a freshly migrated database, owner login. `pnpm db:test` provides it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@lugsy/contracts';
import { createPgTenancy, STANDARD_PLANS, STANDARD_ROLES } from '../src/public';
import type { MemoryFixture } from '../src/testing';
import { tenancyContract } from './tenancy.contract';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');

const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());

async function seed(f: MemoryFixture) {
  await owner.query("insert into core.cells (key, region) values ('test-cell', 'test') on conflict do nothing");
  for (const u of f.users) {
    await owner.query('insert into core.users (id, email, display_name) values ($1, $2, $3)', [u.id, u.email ?? null, u.displayName]);
  }
  for (const o of f.organizations) {
    await owner.query(
      `insert into core.organizations (id, kind, name, plan_id, cell_key, status)
       values ($1, $2, $3, (select id from core.plans where key = $4), 'test-cell', $5)`,
      [o.id, o.kind, o.name, o.planKey, o.status ?? 'active'],
    );
  }
  for (const m of f.memberships) {
    await owner.query('insert into core.memberships (org_id, user_id, role_keys, status) values ($1, $2, $3, $4)', [m.orgId, m.userId, m.roleKeys, m.status ?? 'active']);
  }
  for (const r of f.roles ?? []) {
    await owner.query('insert into core.roles (org_id, key, name, permissions) values ($1, $2, $2, $3)', [r.orgId, r.key, r.permissions]);
  }
}

const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
tenancyContract('postgres', async (fixture) => {
  await seed(fixture);
  return tenancy;
});

describe('postgres only', () => {
  it('seeds exactly the standard roles and plans the code declares', async () => {
    const roles = await owner.query("select key, name, permissions from core.roles where org_id is null order by key");
    expect(roles.rows).toEqual(
      [...STANDARD_ROLES].map((r) => ({ key: r.key, name: r.name, permissions: [...r.permissions] })).sort((a, b) => a.key.localeCompare(b.key)),
    );
    const plans = await owner.query('select key, name, entitlements from core.plans where key = any($1) order by key', [STANDARD_PLANS.map((p) => p.key)]);
    expect(plans.rows).toEqual([...STANDARD_PLANS].map((p) => ({ ...p })).sort((a, b) => a.key.localeCompare(b.key)));
  });

  it('uses only known permissions in the job lifecycle', async () => {
    const { rows } = await owner.query<{ permission: string }>('select distinct permission from jobs.transitions');
    for (const r of rows) expect(PERMISSIONS as readonly string[]).toContain(r.permission);
  });

  it('shows only the selected organization’s people', async () => {
    const [a, b, alice, bob] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await seed({
      users: [{ id: alice, displayName: 'Alice' }, { id: bob, displayName: 'Bob' }],
      organizations: [{ id: a, name: 'A', kind: 'solo_operator', planKey: 'solo' }, { id: b, name: 'B', kind: 'solo_operator', planKey: 'solo' }],
      memberships: [{ orgId: a, userId: alice, roleKeys: ['owner'] }, { orgId: b, userId: bob, roleKeys: ['owner'] }],
    });
    const seen = await tenancy.forOrg({ userId: alice, orgId: a, correlationId: randomUUID() }, async (s) =>
      (await s.tx.query<{ id: string }>('select id from core.users')).rows.map((r) => r.id),
    );
    expect(seen).toEqual([alice]);
    const orgs = await tenancy.forOrg({ userId: alice, orgId: a, correlationId: randomUUID() }, async (s) =>
      (await s.tx.query('select id from core.organizations')).rows.length,
    );
    expect(orgs).toBe(1);
  });

  it('refuses to serve requests from a superuser login', async () => {
    const strict = createPgTenancy(owner);
    await expect(strict.forUser({ userId: randomUUID(), correlationId: randomUUID() }, (s) => s.profile())).rejects.toThrow(/superuser/);
  });

  describe('the lugsy_api login', () => {
    let api: pg.Pool;
    beforeAll(async () => {
      const password = randomBytes(18).toString('base64url');
      await owner.query(`alter role lugsy_api password '${password}'`);
      const u = new URL(url);
      u.username = 'lugsy_api';
      u.password = password;
      api = new pg.Pool({ connectionString: u.toString(), max: 2 });
    });
    afterAll(async () => {
      await api.end();
      await owner.query('alter role lugsy_api password null');
    });

    it('is accepted by the login guard and works through tenant transactions', async () => {
      const user = randomUUID();
      const org = randomUUID();
      await seed({
        users: [{ id: user, displayName: 'Api Login' }],
        organizations: [{ id: org, name: 'Login Check', kind: 'solo_operator', planKey: 'solo' }],
        memberships: [{ orgId: org, userId: user, roleKeys: ['owner'] }],
      });
      const t = createPgTenancy(api);
      const access = await t.forOrg({ userId: user, orgId: org, correlationId: randomUUID() }, async (s) => s.access);
      expect(access.ok).toBe(true);
    });

    it('is a plain login: no superuser, no RLS bypass, no inherited privileges', async () => {
      const { rows } = await owner.query("select rolsuper, rolbypassrls, rolinherit, rolcanlogin, rolcreaterole from pg_roles where rolname = 'lugsy_api'");
      expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false, rolcanlogin: true, rolcreaterole: false });
    });

    it('can read nothing outside a tenant transaction', async () => {
      await expect(api.query('select count(*) from core.organizations')).rejects.toThrow(/permission denied/);
    });
  });
});
