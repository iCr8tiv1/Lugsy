// Must stay the first import: wires traces and metrics before anything creates a tracer or meter.
import { telemetry } from './instrument';
import { log } from '@lugsy/observability';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { createPgTenancy, pgPoolOptions } from '@lugsy/core';
import { createJwtVerifier } from '@lugsy/identity';
import { createApp } from './app';
import { distributorsFrom } from '@lugsy/distributors-adapter';
import { probeStorage, storageFrom } from '@lugsy/storage-adapter';
import { geocoderFrom } from '@lugsy/maps-adapter';
import { paymentsFrom } from '@lugsy/payments-adapter';
import { loadConfig } from './config';
import { createMemoryRateLimiter } from './rate-limit';

// A bad setting stops start-up with one readable line listing every problem, not a stack trace.
const config = (() => {
  try {
    return loadConfig(process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
})();
// The driver reads PGPASSWORD itself; hand it the trimmed value so a pasted line break cannot break sign-in.
if (config.PGPASSWORD) process.env.PGPASSWORD = config.PGPASSWORD;
const pool = new pg.Pool(
  pgPoolOptions({ url: config.DATABASE_URL, max: config.DB_POOL_MAX, sslCa: config.DATABASE_SSL_CA, applicationName: 'lugsy-api' }),
);
// An idle client losing its connection (a database restart, a pooler recycle) must not crash the process.
pool.on('error', (e) => console.error('[db] idle connection error:', e.message));

const identity = config.AUTH_JWKS_URL
  ? createJwtVerifier({ issuer: config.AUTH_ISSUER, audience: config.AUTH_AUDIENCE, jwksUrl: config.AUTH_JWKS_URL })
  : createJwtVerifier({ issuer: config.AUTH_ISSUER, audience: config.AUTH_AUDIENCE, secret: config.AUTH_JWT_SECRET as string });

const tenancy = createPgTenancy(pool);
// Fail fast on a privileged or unreachable login instead of answering every request with 500.
try {
  await tenancy.ready();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  await pool.end();
  process.exit(1);
}

const storage = storageFrom(config);
const storageCheck = await probeStorage(storage);
if (storageCheck.ok) log.info(`[storage] ${config.STORAGE_PROVIDER} storage reachable`);
else console.error(`[storage] ${config.STORAGE_PROVIDER} storage check failed: ${storageCheck.detail}. Photo uploads will fail until it is fixed.`);

const payments = paymentsFrom(config);
const app = createApp({
  identity,
  tenancy,
  payments: payments.provider,
  completeTestCard: payments.completeTestCard,
  paymentsPublicKey: config.PAYMENTS_PROVIDER === 'stripe' ? (config.STRIPE_PUBLISHABLE_KEY ?? null) : null,
  geocoder: geocoderFrom(config),
  distributors: distributorsFrom(config),
  storage,
  rateLimiter: createMemoryRateLimiter(),
  limits: { ipPerMinute: config.RATE_LIMIT_IP_PER_MINUTE, userPerMinute: config.RATE_LIMIT_USER_PER_MINUTE, bookingsPerMinute: config.RATE_LIMIT_BOOKINGS_PER_MINUTE, geocodesPerMinute: config.RATE_LIMIT_GEOCODES_PER_MINUTE },
  trustProxy: config.TRUST_PROXY,
  corsOrigins: config.CORS_ORIGINS,
  now: () => Date.now(),
  release: config.LUGSY_RELEASE,
  readiness: {
    database: async () => (await pool.query('select 1 as ok')).rows.length === 1,
    storage: async () => (await probeStorage(storage)).ok,
  },
});

const server = serve({ fetch: app.fetch, port: config.PORT });
const release = config.LUGSY_RELEASE ? `, release ${config.LUGSY_RELEASE.slice(0, 12)}` : '';
log.info(`LUGSY API listening on :${config.PORT} (${config.NODE_ENV}${release})`);

const shutdown = () => {
  server.close(() => void Promise.allSettled([pool.end(), telemetry.shutdown()]).finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
