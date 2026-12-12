/**
 * The API sets the tenant context at the start of every transaction.
 * Row-level security in Postgres reads app.org_id and app.user_id.
 * orgId is null in a user-only context (e.g. listing the user's organizations).
 */
export interface RequestContext {
  orgId: string | null;
  userId: string | null;
  correlationId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/**
 * Returns the parameterised statement to run first in each transaction. The correlation id is
 * recorded on every event the transaction emits; one that is not a UUID is left out, not trusted.
 */
export function requestContextSql(ctx: RequestContext): { text: string; values: string[] } {
  if (ctx.orgId !== null && !isUuid(ctx.orgId)) throw new Error('orgId must be a UUID');
  if (ctx.userId !== null && !isUuid(ctx.userId)) throw new Error('userId must be a UUID');
  return {
    text: "select set_config('app.org_id', $1, true), set_config('app.user_id', $2, true), set_config('app.correlation_id', $3, true)",
    values: [ctx.orgId ?? '', ctx.userId ?? '', isUuid(ctx.correlationId) ? ctx.correlationId : ''],
  };
}
