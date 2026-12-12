import type { EventEnvelope } from '@lugsy/contracts';

/**
 * Queue adapter. pg-boss (inside Postgres) at Stage 0–1; a managed stream at Stage 2+.
 * Business code depends on this interface only.
 */
export interface QueueAdapter {
  publish(topic: string, event: EventEnvelope): Promise<void>;
  subscribe(topic: string, handler: (event: EventEnvelope) => Promise<void>): Promise<void>;
}

/** Consumers are idempotent: delivery is at-least-once, so repeats are skipped by event id. */
export function idempotent(
  seen: { has(id: string): Promise<boolean>; add(id: string): Promise<void> },
  handler: (event: EventEnvelope) => Promise<void>,
): (event: EventEnvelope) => Promise<void> {
  return async (event) => {
    if (await seen.has(event.id)) return;
    await handler(event);
    await seen.add(event.id);
  };
}
