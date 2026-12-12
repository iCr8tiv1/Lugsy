/**
 * The outbox relay and retention against real Postgres.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgTenancy, createPgWorkerDb, emit } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { defineConsumer, type Consumer } from '../src/consumer';
import { relayOnce } from '../src/relay';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());

const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
const ids = { user: randomUUID(), org: randomUUID() };
const options = { batchSize: 50, leaseSeconds: 60, maxAttempts: 3, now: () => Date.now(), random: () => 0 };

beforeAll(() =>
  seedFixture(owner, {
    users: [{ id: ids.user, displayName: 'Relay Tester' }],
    organizations: [{ id: ids.org, name: 'Relay Co', kind: 'solo_operator', planKey: 'solo' }],
    memberships: [{ orgId: ids.org, userId: ids.user, roleKeys: ['owner'] }],
  }),
);
// Other suites share this database; start each test with an empty outbox.
beforeEach(() => owner.query('delete from core.outbox'));

async function emitCustomerCreated(correlationId: string = randomUUID()): Promise<string> {
  return tenancy.forOrg({ userId: ids.user, orgId: ids.org, correlationId }, (s) =>
    emit(s.tx, 'customer.created', { type: 'customer', id: randomUUID() }, { customerId: randomUUID(), hasEmail: false, hasPhone: false, marketingOk: false }),
  );
}
const outboxRow = async (id: string) => (await owner.query('select attempts, last_error, next_try_at > now() as later from core.outbox where event_id = $1', [id])).rows[0];
const deliveries = async (id: string) => (await owner.query('select consumer from core.event_deliveries where event_id = $1 order by consumer', [id])).rows.map((r) => r.consumer);

describe('relay', () => {
  it('delivers the event, inside its organization, with the request id and actor', async () => {
    const cid = randomUUID();
    const eventId = await emitCustomerCreated(cid);
    const seen: Array<Record<string, unknown>> = [];
    const consumer = defineConsumer({
      name: 'test.inspect',
      topics: ['customer.created'],
      handle: async (e, { tx }) => {
        const org = await tx.query<{ org: string; role: string }>('select core.current_org_id()::text as org, current_user as role');
        seen.push({ id: e.id, orgId: e.orgId, correlationId: e.correlationId, actor: e.actor, ...org.rows[0] });
      },
    });
    expect(await relayOnce(db, [consumer], options)).toMatchObject({ claimed: 1, completed: 1 });
    expect(seen).toEqual([{ id: eventId, orgId: ids.org, correlationId: cid, actor: { kind: 'user', id: ids.user }, org: ids.org, role: 'lugsy_app' }]);
    expect(await outboxRow(eventId)).toBeUndefined();
    expect(await deliveries(eventId)).toEqual(['test.inspect']);
  });

  it('commits a consumer’s database work together with its delivery record, or neither', async () => {
    const eventId = await emitCustomerCreated();
    let fail = true;
    const followUps = async () =>
      (await owner.query("select count(*)::int n, min(actor_kind) kind from core.event_log where event_type = 'vehicle.removed' and payload->>'vehicleId' = $1", [eventId])).rows[0];
    const consumer = defineConsumer({
      name: 'test.atomic',
      topics: ['customer.created'],
      handle: async (e, { tx }) => {
        await emit(tx, 'vehicle.removed', { type: 'vehicle', id: e.id }, { customerId: e.id, vehicleId: e.id }, { actor: 'system' });
        if (fail) throw new Error('step after the write failed');
      },
    });
    expect((await relayOnce(db, [consumer], options)).retried).toBe(1);
    expect(await followUps()).toEqual({ n: 0, kind: null });
    expect(await deliveries(eventId)).toEqual([]);
    expect(await outboxRow(eventId)).toMatchObject({ attempts: 1, later: true, last_error: expect.stringContaining('step after the write failed') });

    fail = false;
    await owner.query('update core.outbox set next_try_at = now() where event_id = $1', [eventId]);
    expect((await relayOnce(db, [consumer], options)).completed).toBe(1);
    expect(await followUps()).toEqual({ n: 1, kind: 'system' });
  });

  it('does not repeat a consumer that already succeeded when another one is retried', async () => {
    const eventId = await emitCustomerCreated();
    let steadyRuns = 0;
    let flakyDown = true;
    const steady: Consumer = { name: 'test.steady', topics: ['customer.created'], handle: async () => void steadyRuns++ };
    const flaky: Consumer = {
      name: 'test.flaky',
      topics: ['customer.created'],
      handle: async () => {
        if (flakyDown) throw new Error('down');
      },
    };
    await relayOnce(db, [steady, flaky], options);
    flakyDown = false;
    await owner.query('update core.outbox set next_try_at = now() where event_id = $1', [eventId]);
    await relayOnce(db, [steady, flaky], options);
    expect(steadyRuns).toBe(1);
    expect(await deliveries(eventId)).toEqual(['test.flaky', 'test.steady']);
  });

  it('dead-letters an event after its last attempt', async () => {
    const eventId = await emitCustomerCreated();
    const broken: Consumer = { name: 'test.broken', topics: ['customer.created'], handle: () => Promise.reject(new Error('always fails')) };
    expect((await relayOnce(db, [broken], { ...options, maxAttempts: 1 })).deadLettered).toBe(1);
    expect(await outboxRow(eventId)).toBeUndefined();
    expect((await owner.query('select topic, attempts, failed, last_error from core.outbox_dead where event_id = $1', [eventId])).rows[0]).toEqual({
      topic: 'customer.created',
      attempts: 1,
      failed: ['test.broken'],
      last_error: 'test.broken: Error: always fails',
    });
  });

  it('lets several workers run at once without delivering any event twice', async () => {
    const made = [];
    for (let i = 0; i < 20; i++) made.push(await emitCustomerCreated());
    const seen: string[] = [];
    const slow: Consumer = {
      name: 'test.count',
      topics: ['customer.created'],
      handle: async (e) => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(e.id);
      },
    };
    const results = await Promise.all([1, 2, 3].map(() => relayOnce(db, [slow], { ...options, batchSize: 8 })));
    for (let i = 0; i < 3; i++) await relayOnce(db, [slow], options);
    expect(results.reduce((n, r) => n + r.claimed, 0)).toBeGreaterThan(0);
    expect(seen.sort()).toEqual([...made].sort());
    expect(new Set(seen).size).toBe(20);
  });

  it('runs a consumer’s work once even when a second worker takes over an expired claim', async () => {
    const eventId = await emitCustomerCreated();
    let runs = 0;
    const slow = defineConsumer({
      name: 'test.slow-once',
      topics: ['customer.created'],
      handle: async (e, { tx }) => {
        runs += 1;
        await new Promise((r) => setTimeout(r, 1500)); // longer than the 1 s lease
        await emit(tx, 'vehicle.removed', { type: 'vehicle', id: e.id }, { customerId: e.id, vehicleId: e.id }, { actor: 'system' });
      },
    });
    const first = relayOnce(db, [slow], { ...options, leaseSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1200)); // the first worker's lease has run out; it is still working
    const second = await relayOnce(db, [slow], { ...options, leaseSeconds: 1 });
    const firstResult = await first;
    expect(second.claimed).toBe(1); // it really did take the event over
    expect([firstResult.completed, second.completed]).toEqual([1, 1]);
    expect(runs).toBe(1);
    const followUps = await owner.query("select count(*)::int n from core.event_log where event_type = 'vehicle.removed' and payload->>'vehicleId' = $1", [eventId]);
    expect(followUps.rows[0]?.n).toBe(1);
    expect(await deliveries(eventId)).toEqual(['test.slow-once']);
    expect(await outboxRow(eventId)).toBeUndefined();
  });

  it('reports the backlog: waiting events, the oldest one’s age, and dead letters', async () => {
    await emitCustomerCreated();
    await emitCustomerCreated();
    const dead = (await owner.query('select count(*)::int n from core.outbox_dead')).rows[0]?.n;
    const b = await db.backlog();
    expect(b.pending).toBe(2);
    expect(b.oldestSeconds).toBeGreaterThanOrEqual(0);
    expect(b.deadLetters).toBe(dead);
    await relayOnce(db, [], options);
    expect((await db.backlog()).pending).toBe(0);
  });

  it('hides a claimed event from other workers until its lease runs out', async () => {
    const eventId = await emitCustomerCreated();
    const first = await db.claim(10, 1); // a worker that claims and then crashes
    expect(first.map((c) => c.envelope.id)).toEqual([eventId]);
    expect(await db.claim(10, 1)).toEqual([]);
    await new Promise((r) => setTimeout(r, 1200));
    const again = await db.claim(10, 60);
    expect(again.map((c) => [c.envelope.id, c.attempts])).toEqual([[eventId, 2]]);
  });

  it('parks an outbox row whose event is missing instead of retrying it forever', async () => {
    const ghost = randomUUID();
    await owner.query("insert into core.outbox (event_id, occurred_at, topic) values ($1, now(), 'customer.created')", [ghost]);
    expect(await db.claim(10, 60)).toEqual([]);
    expect((await owner.query('select last_error from core.outbox_dead where event_id = $1', [ghost])).rows[0]?.last_error).toBe('event not found in core.event_log');
  });
});

describe('retention', () => {
  it('deletes idempotency keys older than a day and old delivery records, and nothing newer', async () => {
    const keyOrg = ids.org;
    await owner.query(
      `insert into core.idempotency_keys (org_id, key, request_hash, response, created_at) values
         ($1, 'old-key-000001', 'h', '{"status":201,"body":{}}', now() - interval '25 hours'),
         ($1, 'new-key-000001', 'h', '{"status":201,"body":{}}', now() - interval '1 hour')`,
      [keyOrg],
    );
    await owner.query(
      `insert into core.event_deliveries (event_id, consumer, delivered_at) values ($1, 'test.old', now() - interval '8 days'), ($2, 'test.new', now())`,
      [randomUUID(), randomUUID()],
    );
    const r = await db.purge(7);
    expect(r.idempotencyKeys).toBeGreaterThanOrEqual(1);
    expect(r.deliveries).toBeGreaterThanOrEqual(1);
    const keys = (await owner.query("select key from core.idempotency_keys where key in ('old-key-000001', 'new-key-000001')")).rows.map((x) => x.key);
    expect(keys).toEqual(['new-key-000001']);
    expect((await owner.query("select consumer from core.event_deliveries where consumer in ('test.old', 'test.new')")).rows.map((x) => x.consumer)).toEqual(['test.new']);
  });
});

describe('the lugsy_workers login', () => {
  let workers: pg.Pool;
  beforeAll(async () => {
    const password = randomBytes(18).toString('base64url');
    await owner.query(`alter role lugsy_workers password '${password}'`);
    const u = new URL(url);
    u.username = 'lugsy_workers';
    u.password = password;
    workers = new pg.Pool({ connectionString: u.toString(), max: 3 });
  });
  afterAll(async () => {
    await workers.end();
    await owner.query('alter role lugsy_workers password null');
  });

  it('is a plain login that the guard accepts and that can relay events', async () => {
    const { rows } = await owner.query("select rolsuper, rolbypassrls, rolinherit, rolcanlogin from pg_roles where rolname = 'lugsy_workers'");
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false, rolcanlogin: true });
    const eventId = await emitCustomerCreated();
    const result = await relayOnce(createPgWorkerDb(workers), [], options);
    expect(result.completed).toBeGreaterThanOrEqual(1);
    expect(await outboxRow(eventId)).toBeUndefined();
  });

  it('cannot read business tables, and sees only expired idempotency keys', async () => {
    await expect(workers.query('select count(*) from booking.customers')).rejects.toThrow(/permission denied/);
    const c = await workers.connect();
    try {
      await c.query('begin');
      await c.query('set local role lugsy_system');
      await expect(c.query('select count(*) from booking.customers')).rejects.toThrow(/permission denied/);
      await c.query('rollback');
      await c.query('begin');
      await c.query('set local role lugsy_system');
      await owner.query("insert into core.idempotency_keys (org_id, key, request_hash, response) values ($1, 'fresh-key-0001', 'h', '{\"status\":201,\"body\":{\"name\":\"x\"}}')", [ids.org]);
      const visible = await c.query("select key from core.idempotency_keys where key = 'fresh-key-0001'");
      expect(visible.rows).toEqual([]);
      await c.query('rollback');
    } finally {
      c.release();
    }
  });
});
