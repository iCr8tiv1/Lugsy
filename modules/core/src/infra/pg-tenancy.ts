import { requestContextSql } from '../app/request-context';
import type { AccessResult, IdempotencyStore, MembershipSummary, OrgScope, Tenancy, Tx, UserProfile, UserScope } from '../app/tenancy';
import { planFromRow } from '../domain/entitlements';
import { permissionsFor } from '../domain/principal';

/** The slice of node-postgres this module uses. The API passes a pg.Pool. */
export interface PgClient {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
  release(destroy?: boolean | Error): void;
}
export interface PgPool {
  connect(): Promise<PgClient>;
}

export interface PgTenancyOptions {
  /**
   * The API must log in as a role that is neither a superuser nor able to bypass row-level security
   * (lugsy_api in production). Only test harnesses that connect as the database owner set this.
   */
  allowPrivilegedLogin?: boolean;
}

const asTx = (client: PgClient): Tx => ({
  query: async <R extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
    const r = await client.query(text, values);
    return { rows: r.rows as R[] };
  },
});

async function loadAccess(tx: Tx, userId: string, orgId: string): Promise<AccessResult> {
  const { rows } = await tx.query<{
    kind: string;
    org_status: string;
    plan_key: string;
    entitlements: unknown;
    role_keys: string[] | null;
    membership_status: string | null;
    unit_id: string | null;
    flags: string[];
  }>(
    `select o.kind, o.status as org_status, p.key as plan_key, p.entitlements,
            m.role_keys, m.status as membership_status, m.unit_id, core.flags_for_org(o.id) as flags
       from core.organizations o
       join core.plans p on p.id = o.plan_id
       left join core.memberships m on m.org_id = o.id and m.user_id = $1
      where o.id = $2`,
    [userId, orgId],
  );
  const row = rows[0];
  // An organization that does not exist looks the same as one the caller does not belong to.
  if (!row || row.membership_status !== 'active' || !row.role_keys) return { ok: false, reason: 'not_member' };
  if (row.org_status !== 'active') return { ok: false, reason: 'org_inactive' };

  const roles = await tx.query<{ org_id: string | null; key: string; permissions: string[] }>(
    'select org_id, key, permissions from core.roles where key = any($1::text[])',
    [row.role_keys],
  );
  return {
    ok: true,
    principal: {
      userId,
      orgId,
      orgKind: row.kind,
      unitId: row.unit_id,
      roleKeys: row.role_keys,
      permissions: permissionsFor(row.role_keys, roles.rows.map((r) => ({ orgId: r.org_id, key: r.key, permissions: r.permissions }))),
      plan: planFromRow(row.plan_key, row.entitlements),
      flags: new Set(row.flags),
    },
  };
}

const idempotencyFor = (tx: Tx): IdempotencyStore => ({
  async claim(key, requestHash) {
    // Blocks while another open transaction holds the same key; continues once it commits or rolls back.
    const inserted = await tx.query(
      `insert into core.idempotency_keys (org_id, key, request_hash)
       values ((select core.current_org_id()), $1, $2)
       on conflict do nothing returning key`,
      [key, requestHash],
    );
    if (inserted.rows.length === 1) return { kind: 'new' };
    const { rows } = await tx.query<{ request_hash: string; response: { status: number; body: unknown } | null }>(
      'select request_hash, response from core.idempotency_keys where org_id = (select core.current_org_id()) and key = $1',
      [key],
    );
    const row = rows[0];
    if (!row || row.request_hash !== requestHash) return { kind: 'mismatch' };
    if (!row.response) throw new Error(`idempotency key ${key} was committed without a response`);
    return { kind: 'replay', response: row.response };
  },
  async record(key, response) {
    await tx.query('update core.idempotency_keys set response = $2 where org_id = (select core.current_org_id()) and key = $1', [
      key,
      JSON.stringify(response),
    ]);
  },
});

const userScopeFor = (tx: Tx): UserScope => ({
  tx,
  async profile(): Promise<UserProfile | null> {
    const { rows } = await tx.query<{ id: string; email: string | null; display_name: string }>(
      'select id, email, display_name from core.users where id = (select core.current_user_id())',
    );
    const r = rows[0];
    return r ? { id: r.id, email: r.email, displayName: r.display_name } : null;
  },
  async organizations(): Promise<MembershipSummary[]> {
    const { rows } = await tx.query<{ id: string; name: string; kind: string; role_keys: string[]; plan_key: string; time_zone: string; currency: string; flags: string[] }>(
      `select o.id, o.name, o.kind, m.role_keys, p.key as plan_key, o.time_zone, o.currency, core.flags_for_org(o.id) as flags
         from core.memberships m
         join core.organizations o on o.id = m.org_id
         join core.plans p on p.id = o.plan_id
        where m.user_id = (select core.current_user_id()) and m.status = 'active' and o.status = 'active'
        order by o.name, o.id`,
    );
    return rows.map((r) => ({ orgId: r.id, name: r.name, kind: r.kind, roleKeys: r.role_keys, planKey: r.plan_key, timeZone: r.time_zone, currency: r.currency, flags: r.flags }));
  },
});

/** Postgres implementation of Tenancy. Every transaction runs as lugsy_app with the tenant context set. */
export function createPgTenancy(pool: PgPool, options: PgTenancyOptions = {}): Tenancy {
  let guard: Promise<void> | null = null;
  const checkLogin = () =>
    (guard ??= (async () => {
      const client = await pool.connect();
      try {
        const { rows } = await client.query('select rolsuper, rolbypassrls from pg_catalog.pg_roles where rolname = session_user');
        const r = rows[0] as { rolsuper: boolean; rolbypassrls: boolean } | undefined;
        if (!options.allowPrivilegedLogin && (!r || r.rolsuper || r.rolbypassrls)) {
          throw new Error('Refusing to serve requests: the database login is a superuser or bypasses row-level security. Log in as lugsy_api.');
        }
      } finally {
        client.release();
      }
    })().catch((e: unknown) => {
      guard = null;
      throw e;
    }));

  async function transaction<T>(orgId: string | null, userId: string | null, correlationId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    await checkLogin();
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query('begin');
      await client.query('set local role lugsy_app');
      const ctx = requestContextSql({ orgId, userId, correlationId });
      await client.query(ctx.text, ctx.values);
      const out = await fn(asTx(client));
      await client.query('commit');
      return out;
    } catch (e) {
      try {
        await client.query('rollback');
      } catch {
        broken = true;
      }
      throw e;
    } finally {
      client.release(broken);
    }
  }

  return {
    ready: () => checkLogin(),
    forUser: (ctx, fn) => transaction(null, ctx.userId, ctx.correlationId, (tx) => fn(userScopeFor(tx))),
    forSystem: (ctx, fn) => transaction(ctx.orgId, null, ctx.correlationId, fn),
    forPublic: (ctx, fn) => transaction(null, null, ctx.correlationId, fn),
    forOrg: (ctx, fn) =>
      transaction(ctx.orgId, ctx.userId, ctx.correlationId, async (tx) => {
        const scope: OrgScope = { tx, access: await loadAccess(tx, ctx.userId, ctx.orgId), idempotency: idempotencyFor(tx) };
        return fn(scope);
      }),
  };
}
