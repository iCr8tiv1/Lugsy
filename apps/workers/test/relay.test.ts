import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@lugsy/contracts';
import type { ClaimedEvent, Tx, WorkerDb } from '@lugsy/core';
import { retryDelaySeconds } from '../src/backoff';
import { defineConsumer, type Consumer } from '../src/consumer';
import { relayOnce } from '../src/relay';

const orgId = '0190a000-0000-7000-8000-0000000000f1';
const event = (n: number, type = 'customer.created', payload: Record<string, unknown> = { customerId: orgId, hasEmail: false, hasPhone: true, marketingOk: false }): EventEnvelope => ({
  id: `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  type,
  version: 1,
  orgId,
  aggregate: { type: 'customer', id: orgId },
  actor: { kind: 'user' },
  occurredAt: '2027-01-01T00:00:00.000Z',
  payload,
});

/** In-memory outbox with the same contract as the Postgres worker database. */
function fakeDb(events: EventEnvelope[]) {
  const outbox = new Map(events.map((e) => [e.id, { envelope: e, attempts: 0, due: true, lastError: '' }]));
  const deliveries = new Set<string>();
  const dead: Array<{ id: string; failed: readonly string[] }> = [];
  const retries: Array<{ id: string; delay: number }> = [];
  const noSql: Tx = { query: () => Promise.reject(new Error('no sql')) };
  const db: WorkerDb = {
    ready: () => Promise.resolve(),
    sweep: (fn) => fn(noSql),
    inOrg: (_orgId, _correlationId, fn) => fn(noSql),
    async claim(limit) {
      const due = [...outbox.values()].filter((o) => o.due).slice(0, limit);
      return due.map((o): ClaimedEvent => {
        o.attempts += 1;
        o.due = false;
        return { envelope: o.envelope, attempts: o.attempts, delivered: new Set([...deliveries].filter((d) => d.startsWith(o.envelope.id)).map((d) => d.split('|')[1] ?? '')) };
      });
    },
    async deliver(e, consumer, work) {
      if (deliveries.has(`${e.id}|${consumer}`)) return 'already_delivered';
      await work(noSql);
      deliveries.add(`${e.id}|${consumer}`);
      return 'delivered';
    },
    async backlog() {
      return { pending: outbox.size, oldestSeconds: 0, deadLetters: dead.length };
    },
    async complete(id) {
      outbox.delete(id);
    },
    async retryLater(id, delay, error) {
      const o = outbox.get(id);
      if (o) Object.assign(o, { due: true, lastError: error });
      retries.push({ id, delay });
    },
    async deadLetter(id, failed) {
      outbox.delete(id);
      dead.push({ id, failed });
    },
    async purge() {
      return { idempotencyKeys: 0, deliveries: 0 };
    },
  };
  return { db, outbox, deliveries, dead, retries };
}

const options = { batchSize: 10, leaseSeconds: 60, maxAttempts: 3, now: () => Date.parse('2027-01-01T00:00:05Z'), random: () => 0 };

const recorder = (name: string, topics: Consumer['topics'], fail: () => boolean = () => false) => {
  const seen: string[] = [];
  const consumer: Consumer = {
    name,
    topics,
    handle: async (e) => {
      if (fail()) throw new Error(`${name} is down`);
      seen.push(e.id);
    },
  };
  return { consumer, seen };
};

describe('relay', () => {
  it('hands each event to the consumers subscribed to its type, then clears it', async () => {
    const f = fakeDb([event(1), event(2, 'vehicle.added')]);
    const a = recorder('alpha', ['customer.created']);
    const b = recorder('bravo', ['vehicle.added', 'customer.created']);
    const r = await relayOnce(f.db, [a.consumer, b.consumer], options);
    expect(r).toEqual({ claimed: 2, completed: 2, retried: 0, deadLettered: 0 });
    expect(a.seen).toEqual([event(1).id]);
    expect(b.seen).toEqual([event(1).id, event(2).id]);
    expect(f.outbox.size).toBe(0);
  });

  it('drains the outbox when no consumer is subscribed', async () => {
    const f = fakeDb([event(1)]);
    expect((await relayOnce(f.db, [], options)).completed).toBe(1);
    expect(f.outbox.size).toBe(0);
  });

  it('retries only the consumer that failed, with back-off', async () => {
    let down = true;
    const f = fakeDb([event(1)]);
    const ok = recorder('steady', ['customer.created']);
    const flaky = recorder('flaky', ['customer.created'], () => down);
    expect(await relayOnce(f.db, [ok.consumer, flaky.consumer], options)).toMatchObject({ retried: 1, completed: 0 });
    expect(f.retries).toEqual([{ id: event(1).id, delay: 10 }]);
    expect(f.outbox.get(event(1).id)?.lastError).toContain('flaky is down');

    down = false;
    expect(await relayOnce(f.db, [ok.consumer, flaky.consumer], options)).toMatchObject({ completed: 1 });
    expect(ok.seen).toEqual([event(1).id]); // not repeated
    expect(flaky.seen).toEqual([event(1).id]);
  });

  it('dead-letters an event once its attempts run out, naming the failing consumers', async () => {
    const f = fakeDb([event(1)]);
    const broken = recorder('broken', ['customer.created'], () => true);
    for (let i = 0; i < 3; i++) await relayOnce(f.db, [broken.consumer], options);
    expect(f.dead).toEqual([{ id: event(1).id, failed: ['broken'] }]);
    expect(f.outbox.size).toBe(0);
  });

  it('gives typed consumers parsed payloads and treats a bad payload as a failure', async () => {
    const got: boolean[] = [];
    const typed = defineConsumer({
      name: 'typed',
      topics: ['customer.created'],
      handle: async (e) => {
        got.push(e.payload.hasPhone);
      },
    });
    const good = fakeDb([event(1)]);
    await relayOnce(good.db, [typed], options);
    expect(got).toEqual([true]);
    const bad = fakeDb([event(2, 'customer.created', { customerId: 'nope' })]);
    expect((await relayOnce(bad.db, [typed], options)).retried).toBe(1);
  });

  it('rejects consumer names that would be hard to key on', () => {
    expect(() => defineConsumer({ name: 'Bad Name', topics: ['customer.created'], handle: async () => {} })).toThrow();
  });
});

describe('retry delay', () => {
  it('doubles from 10 seconds, caps at an hour, and adds up to 20% jitter', () => {
    expect([1, 2, 3, 4].map((a) => retryDelaySeconds(a, 0))).toEqual([10, 20, 40, 80]);
    expect(retryDelaySeconds(20, 0)).toBe(3600);
    expect(retryDelaySeconds(1, 0.999)).toBe(12);
  });
});
