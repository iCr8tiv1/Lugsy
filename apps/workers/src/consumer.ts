import type { z } from 'zod';
import { EVENTS, type EventEnvelope, type EventType } from '@lugsy/contracts';
import type { Tx } from '@lugsy/core';

/**
 * A consumer reacts to events. Delivery is at least once and in roughly the order events happened,
 * not strictly: handlers must tolerate an event arriving again or late (use ids and versions).
 * Work done through ctx.tx commits together with the delivery record, so a handler's database
 * changes happen exactly once. Side effects outside the database (email, webhooks) must be
 * idempotent on event.id.
 */
export interface Consumer {
  /** Stable name; delivery records are keyed by it. Renaming a consumer re-delivers its backlog. */
  name: string;
  topics: readonly EventType[];
  handle(event: EventEnvelope, ctx: ConsumerContext): Promise<void>;
}

export interface ConsumerContext {
  /** A transaction as lugsy_app inside the event's organization. Emit follow-up events with actor 'system'. */
  tx: Tx;
}

export type TypedEvent<T extends EventType> = {
  [K in T]: Omit<EventEnvelope, 'type' | 'payload'> & { type: K; payload: z.output<(typeof EVENTS)[K]['payload']> };
}[T];

/** Declares a consumer whose handler receives payloads parsed against the event registry. */
export function defineConsumer<T extends EventType>(def: {
  name: string;
  topics: readonly T[];
  handle(event: TypedEvent<T>, ctx: ConsumerContext): Promise<void>;
}): Consumer {
  if (!/^[a-z][a-z0-9_.-]{2,62}$/.test(def.name)) throw new Error(`Consumer name "${def.name}" must be lowercase letters, digits, . _ -`);
  return {
    name: def.name,
    topics: def.topics,
    handle: (event, ctx) => {
      const type = event.type as T;
      const payload: unknown = EVENTS[type].payload.parse(event.payload);
      return def.handle({ ...event, type, payload } as TypedEvent<T>, ctx);
    },
  };
}
