import { SpanStatusCode } from '@opentelemetry/api';
import type { WorkerDb } from '@lugsy/core';
import type { Consumer } from './consumer';
import { retryDelaySeconds } from './backoff';
import { deadLettered, delivered, deliveryLag, failed, tracer } from './telemetry';

export interface RelayOptions {
  batchSize: number;
  leaseSeconds: number;
  maxAttempts: number;
  now: () => number;
  random: () => number;
}

export interface RelayResult {
  claimed: number;
  completed: number;
  retried: number;
  deadLettered: number;
}

const message = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/**
 * One pass of the outbox relay: claim due events, hand each to every consumer subscribed to its type
 * that has not handled it yet, then complete it, schedule a retry, or dead-letter it.
 * Safe to run in several processes at once: claims skip rows another worker holds.
 */
export async function relayOnce(db: WorkerDb, consumers: readonly Consumer[], options: RelayOptions): Promise<RelayResult> {
  return tracer.startActiveSpan('relay.batch', async (span) => {
    const result: RelayResult = { claimed: 0, completed: 0, retried: 0, deadLettered: 0 };
    try {
      const batch = await db.claim(options.batchSize, options.leaseSeconds);
      result.claimed = batch.length;
      for (const item of batch) {
        const { envelope } = item;
        const failures: Array<{ consumer: string; error: string }> = [];
        for (const consumer of consumers) {
          if (!(consumer.topics as readonly string[]).includes(envelope.type) || item.delivered.has(consumer.name)) continue;
          try {
            // 'already_delivered' means another worker finished it while we waited: success, not a repeat.
            const outcome = await db.deliver(envelope, consumer.name, (tx) => consumer.handle(envelope, { tx }));
            delivered.add(1, { consumer: consumer.name, topic: envelope.type, outcome });
          } catch (e) {
            failures.push({ consumer: consumer.name, error: message(e) });
            failed.add(1, { consumer: consumer.name, topic: envelope.type });
          }
        }
        if (failures.length === 0) {
          await db.complete(envelope.id);
          deliveryLag.record(Math.max(0, options.now() - Date.parse(envelope.occurredAt)), { topic: envelope.type });
          result.completed += 1;
          continue;
        }
        const error = failures.map((f) => `${f.consumer}: ${f.error}`).join(' | ');
        if (item.attempts >= options.maxAttempts) {
          await db.deadLetter(envelope.id, failures.map((f) => f.consumer), error);
          deadLettered.add(1, { topic: envelope.type });
          result.deadLettered += 1;
          console.error(`[relay] event ${envelope.id} (${envelope.type}) dead-lettered after ${item.attempts} attempts: ${error}`);
        } else {
          await db.retryLater(envelope.id, retryDelaySeconds(item.attempts, options.random()), error);
          result.retried += 1;
        }
      }
      span.setAttributes({ 'lugsy.relay.claimed': result.claimed, 'lugsy.relay.completed': result.completed });
      return result;
    } catch (e) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.recordException(e instanceof Error ? e : new Error(String(e)));
      throw e;
    } finally {
      span.end();
    }
  });
}
