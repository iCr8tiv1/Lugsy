import type { Tx } from './tenancy';

/**
 * Erasure reaches stored API responses too. Idempotency keys keep each mutating request's response
 * (which may hold a name, phone, VIN or address) until the retention job clears them. This replaces
 * every stored response about a resource with a short problem, so a late retry gets that problem
 * instead of the personal details, and is not run again.
 */
export async function redactStoredResponses(
  tx: Tx,
  resourceId: string,
  replacement: { status: number; code: string; title: string },
): Promise<number> {
  const { rows } = await tx.query(
    `update core.idempotency_keys
        set response = jsonb_build_object('status', $2::int, 'body', jsonb_build_object('status', $2::int, 'code', $3::text, 'title', $4::text))
      where org_id = (select core.current_org_id())
        and response is not null
        and (response->'body'->>'id' = $1 or response->'body'->>'customerId' = $1)
      returning key`,
    [resourceId, replacement.status, replacement.code, replacement.title],
  );
  return rows.length;
}
