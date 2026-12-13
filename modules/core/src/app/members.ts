import type { Tx } from './tenancy';
import { permissionsFor } from '../domain/principal';

/**
 * Whether a user is an active member of the current organization whose roles grant `permission`.
 * Other modules use this (e.g. to check a technician can be assigned a job) instead of reading
 * core's membership tables.
 */
export async function memberCan(tx: Tx, userId: string, permission: string): Promise<boolean> {
  const m = await tx.query<{ role_keys: string[] }>(
    "select role_keys from core.memberships where user_id = $1 and status = 'active'",
    [userId],
  );
  const roleKeys = m.rows[0]?.role_keys;
  if (!roleKeys) return false;
  const roles = await tx.query<{ org_id: string | null; key: string; permissions: string[] }>(
    'select org_id, key, permissions from core.roles where key = any($1::text[])',
    [roleKeys],
  );
  return permissionsFor(roleKeys, roles.rows.map((r) => ({ orgId: r.org_id, key: r.key, permissions: r.permissions }))).has(permission);
}

/** Active members of the current organization whose roles grant `permission`, by name. */
export async function membersWithPermission(tx: Tx, permission: string): Promise<Array<{ userId: string; name: string }>> {
  const m = await tx.query<{ user_id: string; role_keys: string[]; display_name: string }>(
    `select m.user_id, m.role_keys, u.display_name
       from core.memberships m join core.users u on u.id = m.user_id
      where m.status = 'active'
      order by u.display_name, m.user_id`,
  );
  if (m.rows.length === 0) return [];
  const allKeys = [...new Set(m.rows.flatMap((r) => r.role_keys))];
  const roles = await tx.query<{ org_id: string | null; key: string; permissions: string[] }>(
    'select org_id, key, permissions from core.roles where key = any($1::text[])',
    [allKeys],
  );
  const defs = roles.rows.map((r) => ({ orgId: r.org_id, key: r.key, permissions: r.permissions }));
  return m.rows.filter((r) => permissionsFor(r.role_keys, defs).has(permission)).map((r) => ({ userId: r.user_id, name: r.display_name }));
}

/** A member's display name in the current organization, or null when they are not an active member. */
export async function memberDisplayName(tx: Tx, userId: string): Promise<string | null> {
  const { rows } = await tx.query<{ display_name: string }>(
    `select u.display_name from core.memberships m join core.users u on u.id = m.user_id
      where m.user_id = $1 and m.status = 'active'`,
    [userId],
  );
  return rows[0]?.display_name ?? null;
}

/** Display names of active members, for lists that show who is assigned. Missing ids are simply absent. */
export async function memberDisplayNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (userIds.length === 0) return names;
  const { rows } = await tx.query<{ user_id: string; display_name: string }>(
    `select m.user_id, u.display_name from core.memberships m join core.users u on u.id = m.user_id
      where m.user_id = any($1::uuid[]) and m.status = 'active'`,
    [userIds],
  );
  for (const r of rows) names.set(r.user_id, r.display_name);
  return names;
}
