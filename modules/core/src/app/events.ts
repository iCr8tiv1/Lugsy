import { EVENTS, type EventPayload, type EventType } from '@lugsy/contracts';
import type { Tx } from './tenancy';

/**
 * Records a state change: one event_log row plus one outbox row, in the caller's transaction,
 * so the change and its event commit or roll back together. The payload is validated against
 * its registered schema first; an event that breaks its contract is never written.
 */
export async function emit<T extends EventType>(
  tx: Tx,
  type: T,
  aggregate: { type: string; id: string },
  payload: EventPayload<T>,
): Promise<string> {
  const def = EVENTS[type];
  const parsed: unknown = def.payload.parse(payload);
  const { rows } = await tx.query<{ id: string }>('select core.emit($1, $2, $3, $4::jsonb, $5, $6) as id', [
    aggregate.type,
    aggregate.id,
    type,
    JSON.stringify(parsed),
    'user',
    def.version,
  ]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`core.emit returned no id for ${type}`);
  return id;
}
