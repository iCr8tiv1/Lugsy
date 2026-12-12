import { EventEnvelope } from '@lugsy/contracts';
import { isUuid, requestContextSql } from '../app/request-context';
import type { Tx } from '../app/tenancy';
import type { PgClient, PgPool } from './pg-tenancy';

/** An event claimed from the outbox, ready to deliver. */
export interface ClaimedEvent {
  envelope: EventEnvelope;
  /** Delivery attempts so far, including this one. */
  attempts: number;
  /** Consumers that already handled it on an earlier attempt. */
  delivered: ReadonlySet<string>;
}

export interface Backlog {
  pending: number;
  /** Seconds since the oldest event still in the outbox happened; 0 when empty. */
  oldestSeconds: number;
  deadLetters: number;
}

export interface PurgeResult {
  idempotencyKeys: number;
  deliveries: number;
}

/**
 * What the background workers need from the database. Every transaction runs as lugsy_system
 * (outbox, event log, delivery records, expired keys) or, for a consumer's own work, as lugsy_app
 * with the event's organization set. Neither role can bypass row-level security.
 */
export interface WorkerDb {
  /** Checks the login (not a superuser, no RLS bypass) and the connection. Call once at start-up. */
  ready(): Promise<void>;
  /** Claims up to `limit` due events, hiding them from other workers for `leaseSeconds`. */
  claim(limit: number, leaseSeconds: number): Promise<ClaimedEvent[]>;
  /**
   * Runs one consumer's work for one event in a single transaction. The delivery record is written
   * first and acts as the lock: a second worker holding the same event (say its lease ran out while
   * the first was still busy) waits on it, then sees the work is done and skips. The work runs as
   * lugsy_app inside the event's organization; record and work commit together or not at all.
   */
  deliver(event: EventEnvelope, consumer: string, work: (tx: Tx) => Promise<void>): Promise<'delivered' | 'already_delivered'>;
  /** How much is waiting, how old the oldest event is, and how many events are dead-lettered. */
  backlog(): Promise<Backlog>;
  /** Every consumer succeeded: remove the event from the outbox. */
  complete(eventId: string): Promise<void>;
  /** Some consumer failed: try again after `delaySeconds`. */
  retryLater(eventId: string, delaySeconds: number, error: string): Promise<void>;
  /** Out of attempts: move the event to the dead-letter table for a person to look at. */
  deadLetter(eventId: string, failed: readonly string[], error: string): Promise<void>;
  /** Deletes idempotency keys older than 24 hours and delivery records older than `deliveryDays`. */
  purge(deliveryDays: number): Promise<PurgeResult>;
  /**
   * Cross-company housekeeping as lugsy_system: sees only what a module's migration granted that role
   * (typically which organizations have work due). Do the work itself with inOrg.
   */
  sweep<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Scheduled work for one organization: row-level security applies, and events record actor 'system'. */
  inOrg<T>(orgId: string, correlationId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export function createPgWorkerDb(pool: PgPool, options: { allowPrivilegedLogin?: boolean } = {}): WorkerDb {
  let guard: Promise<void> | null = null;
  const checkLogin = () =>
    (guard ??= (async () => {
      const client = await pool.connect();
      try {
        const { rows } = await client.query('select rolsuper, rolbypassrls from pg_catalog.pg_roles where rolname = session_user');
        const r = rows[0] as { rolsuper: boolean; rolbypassrls: boolean } | undefined;
        if (!options.allowPrivilegedLogin && (!r || r.rolsuper || r.rolbypassrls)) {
          throw new Error('Refusing to run workers: the database login is a superuser or bypasses row-level security. Log in as lugsy_workers.');
        }
      } finally {
        client.release();
      }
    })().catch((e: unknown) => {
      guard = null;
      throw e;
    }));

  async function inTx<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
    await checkLogin();
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query('begin');
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (e) {
      try {
        await client.query('rollback');
      } catch {
        broken = true;
      }
      throw e;
    } finally {
      client.release(broken);
    }
  }
  const asTx = (client: PgClient): Tx => ({
    query: async <R extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => ({ rows: (await client.query(text, values)).rows as R[] }),
  });
  const asSystem = <T>(fn: (client: PgClient) => Promise<T>) =>
    inTx(async (client) => {
      await client.query('set local role lugsy_system');
      return fn(client);
    });

  return {
    ready: () => checkLogin(),
    claim: (limit, leaseSeconds) =>
      asSystem(async (client) => {
        // Claim and read the events in one statement: the event log's key is (occurred_at, id), and
        // occurred_at must not pass through JavaScript, whose dates drop the microseconds.
        const claimed = await client.query(
          `with due as (
             select event_id from core.outbox
              where next_try_at <= now()
              order by next_try_at
              limit $1
              for update skip locked
           ), claimed as (
             update core.outbox o
                set attempts = o.attempts + 1, next_try_at = now() + make_interval(secs => $2)
               from due where o.event_id = due.event_id
             returning o.event_id, o.occurred_at, o.attempts
           )
           select c.event_id, c.attempts, e.id, e.org_id, e.aggregate_type, e.aggregate_id, e.event_type, e.event_version,
                  e.payload, e.actor_user_id, e.actor_kind, e.correlation_id, e.occurred_at
             from claimed c
             left join core.event_log e on e.occurred_at = c.occurred_at and e.id = c.event_id`,
          [limit, leaseSeconds],
        );
        if (claimed.rows.length === 0) return [];
        const rows = claimed.rows as Array<Record<string, unknown> & { event_id: string; attempts: number }>;
        const done = await client.query('select event_id, consumer from core.event_deliveries where event_id = any($1::uuid[])', [rows.map((r) => r.event_id)]);
        const deliveredBy = new Map<string, Set<string>>();
        for (const d of done.rows as Array<{ event_id: string; consumer: string }>) {
          const set = deliveredBy.get(d.event_id) ?? new Set<string>();
          set.add(d.consumer);
          deliveredBy.set(d.event_id, set);
        }
        // An outbox row without its event cannot be delivered; park it rather than retry it forever.
        const orphans = rows.filter((r) => r.id === null).map((r) => r.event_id);
        if (orphans.length > 0) {
          await client.query(
            `with gone as (delete from core.outbox where event_id = any($1::uuid[]) returning event_id, occurred_at, topic, attempts)
             insert into core.outbox_dead (event_id, occurred_at, topic, attempts, failed, last_error)
             select event_id, occurred_at, topic, attempts, '{}', 'event not found in core.event_log' from gone
             on conflict (event_id) do nothing`,
            [orphans],
          );
        }
        return rows.flatMap((e) => {
          if (e.id === null) return [];
          const envelope = EventEnvelope.parse({
            id: e.id,
            type: e.event_type,
            version: e.event_version,
            orgId: e.org_id,
            aggregate: { type: e.aggregate_type, id: e.aggregate_id },
            actor: { kind: e.actor_kind, ...(e.actor_user_id ? { id: e.actor_user_id } : {}) },
            ...(isUuid(e.correlation_id) ? { correlationId: e.correlation_id } : {}),
            occurredAt: (e.occurred_at as Date).toISOString(),
            payload: e.payload,
          });
          return [{ envelope, attempts: e.attempts, delivered: deliveredBy.get(e.event_id) ?? new Set<string>() }];
        });
      }),

    deliver: (event, consumer, work) =>
      inTx(async (client) => {
        await client.query('set local role lugsy_system');
        const claimed = await client.query(
          'insert into core.event_deliveries (event_id, consumer) values ($1, $2) on conflict do nothing returning event_id',
          [event.id, consumer],
        );
        if (claimed.rows.length === 0) return 'already_delivered' as const;
        await client.query('set local role lugsy_app');
        const ctx = requestContextSql({ orgId: event.orgId, userId: null, correlationId: event.correlationId ?? '' });
        await client.query(ctx.text, ctx.values);
        await work({
          query: async <R extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => ({
            rows: (await client.query(text, values)).rows as R[],
          }),
        });
        return 'delivered' as const;
      }),

    backlog: () =>
      asSystem(async (client) => {
        const { rows } = await client.query(
          `select (select count(*)::int from core.outbox) as pending,
                  coalesce((select extract(epoch from now() - min(occurred_at))::int from core.outbox), 0) as oldest_seconds,
                  (select count(*)::int from core.outbox_dead) as dead_letters`,
        );
        const r = rows[0] as { pending: number; oldest_seconds: number; dead_letters: number };
        return { pending: r.pending, oldestSeconds: r.oldest_seconds, deadLetters: r.dead_letters };
      }),

    complete: (eventId) =>
      asSystem(async (client) => {
        await client.query('delete from core.outbox where event_id = $1', [eventId]);
      }),

    retryLater: (eventId, delaySeconds, error) =>
      asSystem(async (client) => {
        await client.query('update core.outbox set next_try_at = now() + make_interval(secs => $2), last_error = $3 where event_id = $1', [
          eventId,
          delaySeconds,
          error.slice(0, 2000),
        ]);
      }),

    deadLetter: (eventId, failed, error) =>
      asSystem(async (client) => {
        await client.query(
          `with gone as (delete from core.outbox where event_id = $1 returning event_id, occurred_at, topic, attempts)
           insert into core.outbox_dead (event_id, occurred_at, topic, attempts, failed, last_error)
           select event_id, occurred_at, topic, attempts, $2, $3 from gone
           on conflict (event_id) do nothing`,
          [eventId, failed, error.slice(0, 2000)],
        );
      }),

    sweep: (fn) => asSystem((client) => fn(asTx(client))),

    inOrg: (orgId, correlationId, fn) =>
      inTx(async (client) => {
        if (!isUuid(orgId)) throw new Error('inOrg needs an organization id');
        await client.query('set local role lugsy_app');
        const ctx = requestContextSql({ orgId, userId: null, correlationId });
        await client.query(ctx.text, ctx.values);
        return fn(asTx(client));
      }),

    purge: (deliveryDays) =>
      asSystem(async (client) => {
        // The policy limits lugsy_system to keys older than 24 hours; the filter says so explicitly too.
        const keys = await client.query("delete from core.idempotency_keys where created_at < now() - interval '24 hours'");
        const deliveries = await client.query('delete from core.event_deliveries where delivered_at < now() - make_interval(days => $1)', [deliveryDays]);
        return { idempotencyKeys: keys.rowCount ?? 0, deliveries: deliveries.rowCount ?? 0 };
      }),
  };
}
