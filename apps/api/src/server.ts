import { serve } from '@hono/node-server';
import pg from 'pg';
import { createPgTenancy } from '@lugsy/core';
import { createJwtVerifier } from '@lugsy/identity';
import { createApp } from './app';
import { distributorsFrom } from '@lugsy/distributors-adapter';
import { paymentsProviderFrom } from '@lugsy/payments-adapter';
import { loadConfig } from './config';
import { createMemoryRateLimiter } from './rate-limit';

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: config.DB_POOL_MAX });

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

const app = createApp({
  identity,
  tenancy,
  payments: paymentsProviderFrom(config),
  distributors: distributorsFrom(config),
  rateLimiter: createMemoryRateLimiter(),
  limits: { ipPerMinute: config.RATE_LIMIT_IP_PER_MINUTE, userPerMinute: config.RATE_LIMIT_USER_PER_MINUTE, bookingsPerMinute: config.RATE_LIMIT_BOOKINGS_PER_MINUTE },
  trustProxy: config.TRUST_PROXY,
  now: () => Date.now(),
});

const server = serve({ fetch: app.fetch, port: config.PORT });
console.warn(`LUGSY API listening on :${config.PORT}`);

const shutdown = () => {
  server.close(() => void pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
