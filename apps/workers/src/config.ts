import { z } from 'zod';

/** Worker settings, read once from the environment. */
export const WorkerConfig = z.object({
  /** Must log in as lugsy_workers. The workers refuse superuser or RLS-bypassing logins. */
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgres:// URL'),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(50).default(5),
  RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  RELAY_IDLE_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  RELAY_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  RELAY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(12),
  RETENTION_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  DELIVERY_RECORD_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  BACKLOG_CHECK_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  /** Warn when the oldest undelivered event is older than this. */
  BACKLOG_WARN_SECONDS: z.coerce.number().int().min(10).max(86_400).default(300),
  NODE_ENV: z.string().default('development'),
  /** Offers the in-memory test distributor outside production (never in production). */
  ENABLE_TEST_DISTRIBUTOR: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  /** How often to check tire orders against their deadlines. */
  DEADLINE_CHECK_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  /** Must match the API: refunds go to the same processor that took the payment. */
  PAYMENTS_PROVIDER: z.enum(['stripe', 'test']).default('test'),
  STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
  TEST_PAYMENTS_WEBHOOK_SECRET: z.string().min(16).default('whsec_local_development_only'),
});
export type WorkerConfig = z.infer<typeof WorkerConfig>;

export function loadConfig(env: Record<string, string | undefined>): WorkerConfig {
  const r = WorkerConfig.safeParse(env);
  if (!r.success) throw new Error(`Invalid worker configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return r.data;
}
