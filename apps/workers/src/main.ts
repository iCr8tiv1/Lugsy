import pg from 'pg';
import { createPgWorkerDb } from '@lugsy/core';
import { loadConfig } from './config';
import { createMonitor } from './monitor';
import { distributorsFrom } from '@lugsy/distributors-adapter';
import { paymentsProviderFrom } from '@lugsy/payments-adapter';
import { buildConsumers } from './consumers';
import { sweepAbandonedBookings, sweepLateOrders, sweepPlanning } from './retention';
import { runLoop } from './loop';
import { relayOnce } from './relay';
import { lateOrders, plansBuilt, purged } from './telemetry';

const config = loadConfig(process.env);
// Throws on a production start with the test provider or missing Stripe keys, before anything runs.
const consumers = buildConsumers({ payments: paymentsProviderFrom(config), distributors: distributorsFrom(config) });
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: config.DB_POOL_MAX });
const db = createPgWorkerDb(pool);
const stop = new AbortController();

// Fail fast on a privileged or unreachable login instead of logging the same error every second.
try {
  await db.ready();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  await pool.end();
  process.exit(1);
}

const monitor = createMonitor(db, { now: () => Date.now(), warnOldestSeconds: config.BACKLOG_WARN_SECONDS, warn: (m) => console.warn(m) });

const relay = runLoop(
  'relay',
  async () => {
    const r = await relayOnce(db, consumers, {
      batchSize: config.RELAY_BATCH_SIZE,
      leaseSeconds: config.RELAY_LEASE_SECONDS,
      maxAttempts: config.RELAY_MAX_ATTEMPTS,
      now: () => Date.now(),
      random: () => Math.random(),
    });
    monitor.recordRelayPass();
    return { busy: r.claimed === config.RELAY_BATCH_SIZE };
  },
  config.RELAY_IDLE_MS,
  stop.signal,
);

const retention = runLoop(
  'retention',
  async () => {
    const r = await db.purge(config.DELIVERY_RECORD_DAYS);
    purged.add(r.idempotencyKeys, { table: 'core.idempotency_keys' });
    purged.add(r.deliveries, { table: 'core.event_deliveries' });
    purged.add(await sweepAbandonedBookings(db), { table: 'booking.online_bookings' });
    return { busy: false };
  },
  config.RETENTION_INTERVAL_MINUTES * 60_000,
  stop.signal,
);

const deadlinesLoop = runLoop(
  'deadlines',
  async () => {
    lateOrders.add(await sweepLateOrders(db));
    plansBuilt.add(await sweepPlanning(db, (orgId, e) => console.error(`[planning] org ${orgId}: ${e instanceof Error ? e.message : String(e)}`)));
    return { busy: false };
  },
  config.DEADLINE_CHECK_MINUTES * 60_000,
  stop.signal,
);

const watch = runLoop(
  'monitor',
  async () => {
    await monitor.check();
    return { busy: false };
  },
  config.BACKLOG_CHECK_SECONDS * 1000,
  stop.signal,
);

console.warn(`LUGSY workers running: ${consumers.length} consumers, relay every ${config.RELAY_IDLE_MS} ms when idle`);

const shutdown = () => {
  stop.abort();
  void Promise.all([relay, retention, deadlinesLoop, watch])
    .then(() => pool.end())
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 15_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
