/**
 * The API sets the tenant context at the start of every transaction.
 * Row-level security in Postgres reads app.org_id and app.user_id.
 */
export interface RequestContext {
  orgId: string;
  userId: string | null;
  correlationId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns the parameterised statement to run first in each transaction. */
export function requestContextSql(ctx: RequestContext): { text: string; values: string[] } {
  if (!UUID.test(ctx.orgId)) throw new Error('orgId must be a UUID');
  if (ctx.userId !== null && !UUID.test(ctx.userId)) throw new Error('userId must be a UUID');
  return {
    text: "select set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)",
    values: [ctx.orgId, ctx.userId ?? ''],
  };
}
