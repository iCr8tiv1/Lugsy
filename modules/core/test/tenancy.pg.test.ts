/**
 * Runs the tenancy contract against real Postgres, plus checks only a database can answer.
 * Needs LUGSY_TEST_DATABASE_URL: a freshly migrated database, owner login. `pnpm db:test` provides it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@lugsy/contracts';
import { createPgTenancy, emit, STANDARD_PLANS, STANDARD_ROLES } from '../src/public';
import { seedFixture, type MemoryFixture } from '../src/testing';
import { tenancyContract } from './tenancy.contract';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');

const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());

const seed = (f: MemoryFixture) => seedFixture(owner, f);

const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
tenancyContract('postgres', async (fixture) => {
  await seed(fixture);
  return tenancy;
});

describe('postgres only', () => {
  it('seeds exactly the standard roles and plans the code declares', async () => {
    // Permissions compare as sets: later migrations append to a role's array.
    const roles = await owner.query<{ key: string; name: string; permissions: string[] }>(
      'select key, name, permissions from core.roles where org_id is null order by key',
    );
    expect(roles.rows.map((r) => ({ ...r, permissions: [...r.permissions].sort() }))).toEqual(
      [...STANDARD_ROLES].map((r) => ({ key: r.key, name: r.name, permissions: [...r.permissions].sort() })).sort((a, b) => a.key.localeCompare(b.key)),
    );
    const plans = await owner.query('select key, name, entitlements from core.plans where key = any($1) order by key', [STANDARD_PLANS.map((p) => p.key)]);
    expect(plans.rows).toEqual([...STANDARD_PLANS].map((p) => ({ ...p })).sort((a, b) => a.key.localeCompare(b.key)));
  });

  it('makes ids that sort in the order they were made, even within one millisecond', async () => {
    const { rows } = await owner.query<{ ids: string[] }>('select array_agg(core.uuid_v7() order by g) as ids from generate_series(1, 2000) g');
    const ids = rows[0]?.ids ?? [];
    expect(new Set(ids).size).toBe(2000);
    expect([...ids].sort()).toEqual(ids);
    for (const id of ids.slice(0, 5)) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The first 48 bits are still the Unix time in milliseconds.
    const ms = parseInt((ids[0] ?? '').replace(/-/g, '').slice(0, 12), 16);
    expect(Math.abs(ms - Date.now())).toBeLessThan(60_000);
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

  it('limits system work to its organization and records system events', async () => {
    const [a, b, alice] = [randomUUID(), randomUUID(), randomUUID()];
    await seed({
      users: [{ id: alice, displayName: 'Alice' }],
      organizations: [{ id: a, name: 'Sys A', kind: 'solo_operator', planKey: 'solo' }, { id: b, name: 'Sys B', kind: 'solo_operator', planKey: 'solo' }],
      memberships: [{ orgId: a, userId: alice, roleKeys: ['owner'] }],
    });
    const seen = await tenancy.forSystem({ orgId: a, correlationId: randomUUID() }, async (tx) => {
      const orgs = (await tx.query<{ id: string }>('select id from core.organizations')).rows.map((r) => r.id);
      const ev = await emit(tx, 'van.created', { type: 'van', id: alice }, { vanId: alice, status: 'active', version: 1 });
      return { orgs, ev };
    });
    expect(seen.orgs).toEqual([a]);
    expect((await owner.query('select actor_kind, actor_user_id from core.event_log where id = $1', [seen.ev])).rows[0]).toEqual({ actor_kind: 'system', actor_user_id: null });
  });

  it('gives public work no organization and no user, so tenant rows stay hidden and events cannot be written', async () => {
    const a = randomUUID();
    await seed({ users: [], organizations: [{ id: a, name: 'Public A', kind: 'solo_operator', planKey: 'solo' }], memberships: [] });
    const seen = await tenancy.forPublic({ correlationId: randomUUID() }, async (tx) => (await tx.query('select id from core.organizations')).rows.length);
    expect(seen).toBe(0);
    await expect(tenancy.forPublic({ correlationId: randomUUID() }, (tx) => emit(tx, 'van.created', { type: 'van', id: a }, { vanId: a, status: 'active', version: 1 }))).rejects.toThrow(/org_id is not set/);
  });

  it('refuses to serve requests from a superuser login', async () => {
    const strict = createPgTenancy(owner);
    await expect(strict.ready()).rejects.toThrow(/superuser/);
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
    it('logs in with its statement, lock and idle-transaction limits, whatever connects it', async () => {
      const { rows } = await api.query<{ statement: string; lock: string; idle: string }>(
        "select current_setting('statement_timeout') as statement, current_setting('lock_timeout') as lock, current_setting('idle_in_transaction_session_timeout') as idle",
      );
      expect(rows[0]).toEqual({ statement: '15s', lock: '5s', idle: '30s' });
      const workers = await owner.query<{ rolconfig: string[] }>("select rolconfig from pg_roles where rolname = 'lugsy_workers'");
      expect(workers.rows[0]!.rolconfig).toEqual(
        expect.arrayContaining(['statement_timeout=60s', 'lock_timeout=5s', 'idle_in_transaction_session_timeout=60s']),
      );
    });
  });
});
