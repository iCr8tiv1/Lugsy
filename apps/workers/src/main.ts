// Must stay the first import: wires traces and metrics before anything creates a tracer or meter.
import { telemetry } from './instrument';
import { log } from '@lugsy/observability';
import pg from 'pg';
import { createPgWorkerDb, pgPoolOptions } from '@lugsy/core';
import { loadConfig } from './config';
import { createMonitor } from './monitor';
import { distributorsFrom } from '@lugsy/distributors-adapter';
import { paymentsProviderFrom } from '@lugsy/payments-adapter';
import { probeStorage, storageFrom } from '@lugsy/storage-adapter';
import { messagingFrom } from '@lugsy/messaging-adapter';
import { fitmentCatalogFrom } from '@lugsy/fitment-data-adapter';
import { buildConsumers } from './consumers';
import { sweepAbandonedBookings, sweepLateOrders, sweepPingPartitions, sweepPlanning, sweepSuggestions, syncCatalogIfDue } from './retention';
import { runLoop } from './loop';
import { relayOnce } from './relay';
import { catalogSynced, lateOrders, plansBuilt, purged, suggestionsCount } from './telemetry';
import { startHealthServer, workerHealth } from './health';

// A bad setting stops start-up with one readable line listing every problem, not a stack trace.
const config = (() => {
  try {
    return loadConfig(process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
})();
// Throws on a production start with the test provider or missing Stripe keys, before anything runs.
const storage = storageFrom(config);
const storageCheck = await probeStorage(storage);
if (storageCheck.ok) log.info(`[storage] ${config.STORAGE_PROVIDER} storage reachable`);
else console.error(`[storage] ${config.STORAGE_PROVIDER} storage check failed: ${storageCheck.detail}. Erasing photos will fail until it is fixed.`);
const catalogSource = fitmentCatalogFrom(config);
log.info(`[catalog] ${catalogSource ? `${catalogSource.name} (${catalogSource.kind})` : 'none'}`);
const messaging = messagingFrom(config);
log.info(`[messages] email: ${config.MESSAGING_EMAIL_PROVIDER}, sms: ${config.MESSAGING_SMS_PROVIDER}`);
const consumers = buildConsumers({
  payments: paymentsProviderFrom(config),
  distributors: distributorsFrom(config),
  storage,
  messages: {
    channels: messaging,
    links: { track: (token) => config.TRACK_URL_TEMPLATE.replace('{token}', token), staffApp: config.STAFF_APP_URL },
    now: () => new Date(),
  },
});
// The driver reads PGPASSWORD itself; hand it the trimmed value so a pasted line break cannot break sign-in.
if (config.PGPASSWORD) process.env.PGPASSWORD = config.PGPASSWORD;
const pool = new pg.Pool(
  pgPoolOptions({ url: config.DATABASE_URL, max: config.DB_POOL_MAX, sslCa: config.DATABASE_SSL_CA, applicationName: 'lugsy-workers' }),
);
// An idle client losing its connection (a database restart, a pooler recycle) must not crash the process.
pool.on('error', (e) => console.error('[db] idle connection error:', e.message));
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

let lastRelayPassAt = Date.now();
const health = config.PORT
  ? startHealthServer(config.PORT, () => workerHealth(lastRelayPassAt, Date.now(), config.HEALTH_MAX_RELAY_AGE_SECONDS, config.LUGSY_RELEASE))
  : null;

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
    lastRelayPassAt = Date.now();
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
    const pings = await sweepPingPartitions(db, config.PING_RETENTION_DAYS);
    purged.add(pings.dropped, { table: 'dispatch.van_pings partitions' });
    purged.add(pings.purged, { table: 'dispatch.van_pings_default' });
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
    const s = await sweepSuggestions(db, () => new Date(), (orgId, e) => console.error(`[intel] org ${orgId}: ${e instanceof Error ? e.message : String(e)}`));
    for (const [outcome, n] of Object.entries(s)) if (n > 0) suggestionsCount.add(n, { outcome });
    return { busy: false };
  },
  config.DEADLINE_CHECK_MINUTES * 60_000,
  stop.signal,
);

// The vehicle and tire catalog: checked hourly, synced when its source is due (ADR 0035).
const catalogLoop = catalogSource
  ? runLoop(
      'catalog',
      async () => {
        const r = await syncCatalogIfDue(db, catalogSource, config.CATALOG_SYNC_HOURS);
        if (r) {
          for (const kind of ['vehicles', 'tires', 'wheels', 'retired'] as const) catalogSynced.add(r[kind], { kind, source: catalogSource.code });
          log.info(`[catalog] synced ${catalogSource.code}: ${r.vehicles} vehicles, ${r.tires} tires, ${r.wheels} wheels, ${r.retired} switched off`);
        }
        return { busy: false };
      },
      60 * 60_000,
      stop.signal,
    )
  : Promise.resolve();

const watch = runLoop(
  'monitor',
  async () => {
    await monitor.check();
    return { busy: false };
  },
  config.BACKLOG_CHECK_SECONDS * 1000,
  stop.signal,
);

const release = config.LUGSY_RELEASE ? `, release ${config.LUGSY_RELEASE.slice(0, 12)}` : '';
log.info(
  `LUGSY workers running (${config.NODE_ENV}${release}): ${consumers.length} consumers, relay every ${config.RELAY_IDLE_MS} ms when idle` +
    (health ? `, health on :${config.PORT}` : ''),
);

const shutdown = () => {
  stop.abort();
  health?.close();
  void Promise.all([relay, retention, deadlinesLoop, catalogLoop, watch])
    .then(() => Promise.allSettled([pool.end(), telemetry.shutdown()]))
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 15_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
