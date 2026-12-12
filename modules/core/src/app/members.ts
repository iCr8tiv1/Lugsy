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
