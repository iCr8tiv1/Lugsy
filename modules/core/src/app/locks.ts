import type { Tx } from './tenancy';

/**
 * Serializes work on one thing within the current organization until the transaction ends, e.g.
 * every assignment for one technician, so two dispatchers cannot double-book them at the same moment.
 */
export async function lockFor(tx: Tx, scope: string, id: string): Promise<void> {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1 || ':' || (select core.current_org_id())::text || ':' || $2, 0))", [scope, id]);
}
