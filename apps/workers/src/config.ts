import { z } from 'zod';
import { databaseTlsProblem, isDeployed, readCaSetting, readPasswordSetting, urlHasPassword } from '@lugsy/core';

const LOCAL_TEST_WEBHOOK_SECRET = 'whsec_local_development_only';

/** Worker settings, read once from the environment. */
export const WorkerConfig = z
  .object({
    /** Must log in as lugsy_workers. The workers refuse superuser or RLS-bypassing logins. */
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgres:// URL'),
    DB_POOL_MAX: z.coerce.number().int().min(2).max(50).default(5),
    /** PEM of the database server's CA; when set its certificate is checked. Literal \n escapes are fine. */
    /** The database password when it is kept out of DATABASE_URL (the driver reads PGPASSWORD); trimmed. */
    PGPASSWORD: z.string().optional().transform(readPasswordSetting),
    DATABASE_SSL_CA: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const ca = readCaSetting(v);
        if (!ca.ok) {
          ctx.addIssue({ code: 'custom', message: 'DATABASE_SSL_CA must be a PEM certificate (-----BEGIN CERTIFICATE-----...), or empty' });
          return z.NEVER;
        }
        return ca.pem;
      }),
    /** When set (hosts set PORT), serve /health on it: 200 while the relay is passing, 503 once it stalls. */
    PORT: z.coerce.number().int().min(1).max(65535).optional(),
    /** /health reports the workers stalled when the relay has not finished a pass for this long. */
    HEALTH_MAX_RELAY_AGE_SECONDS: z.coerce.number().int().min(10).max(3600).default(120),
    /** The build being run (a commit id); reported by /health. */
    LUGSY_RELEASE: z.string().max(64).optional(),
    RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
    RELAY_IDLE_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
    RELAY_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
    RELAY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(12),
    RETENTION_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
    /** How many days of technicians' GPS trail to keep; older daily partitions are dropped. */
    PING_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    DELIVERY_RECORD_DAYS: z.coerce.number().int().min(1).max(365).default(7),
    BACKLOG_CHECK_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
    /** Warn when the oldest undelivered event is older than this. */
    BACKLOG_WARN_SECONDS: z.coerce.number().int().min(10).max(86_400).default(300),
    NODE_ENV: z.string().default('development'),
    /** Offers the in-memory test distributor outside production (never in production). */
    ENABLE_TEST_DISTRIBUTOR: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    /** How often to check tire orders against their deadlines. */
    // The vehicle and tire catalog (ADR 0035). Unset: the sample outside production, none in production.
    FITMENT_PROVIDER: z.enum(['sample', 'none']).optional(),
    CATALOG_SYNC_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    DEADLINE_CHECK_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
    /** Must match the API: refunds go to the same processor that took the payment. */
    PAYMENTS_PROVIDER: z.enum(['stripe', 'test']).default('test'),
    STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
    STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
    /** Where job photos and signatures are kept: s3 (any S3-compatible service) in deployments, memory locally. */
    STORAGE_PROVIDER: z.enum(['memory', 's3']).default('memory'),
    S3_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().min(1).default('auto'),
    S3_BUCKET: z.string().min(1).optional(),
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    TEST_PAYMENTS_WEBHOOK_SECRET: z.string().min(16).default(LOCAL_TEST_WEBHOOK_SECRET),
    /**
     * Customer and invitation messages (ADR 0028). Email: resend (production), test (records in memory,
     * sends nothing) or off. SMS: test or off until a real provider is added.
     */
    MESSAGING_EMAIL_PROVIDER: z.enum(['resend', 'test', 'off']).default('test'),
    MESSAGING_SMS_PROVIDER: z.enum(['test', 'off']).default('test'),
    /** Secret, set by a person. */
    RESEND_API_KEY: z.string().min(10).optional(),
    /** The address emails come from, on a domain verified with the provider, e.g. notify@lugsy.app. */
    MESSAGING_EMAIL_FROM: z.email().optional(),
    /** The customer's tracking page; {token} is replaced with the job's link token. */
    TRACK_URL_TEMPLATE: z.string().includes('{token}').default('http://localhost:5174/#{token}'),
    /** Where invited staff sign in to accept (the technician app until the console exists). */
    STAFF_APP_URL: z.url().default('http://localhost:5173'),
  })
  .superRefine((e, ctx) => {
    // A deployment with no password would only fail authentication, and repeated failures get the host
    // blocked by the database's network bans; stop before connecting instead.
    if (isDeployed(e.NODE_ENV) && !e.PGPASSWORD && !urlHasPassword(e.DATABASE_URL)) {
      ctx.addIssue({ code: 'custom', path: ['PGPASSWORD'], message: 'No database password: set PGPASSWORD, or put the password in DATABASE_URL' });
    }
    if (e.STORAGE_PROVIDER === 's3' && !(e.S3_ENDPOINT && e.S3_BUCKET && e.S3_ACCESS_KEY_ID && e.S3_SECRET_ACCESS_KEY)) {
      ctx.addIssue({ code: 'custom', path: ['STORAGE_PROVIDER'], message: 'STORAGE_PROVIDER=s3 needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY' });
    }
    // Memory storage forgets every photo on restart and its links cannot be opened: local development only.
    if (isDeployed(e.NODE_ENV) && e.STORAGE_PROVIDER === 'memory') {
      ctx.addIssue({ code: 'custom', path: ['STORAGE_PROVIDER'], message: 'A deployment keeps photos in S3-compatible storage: set STORAGE_PROVIDER=s3 and the S3_* settings' });
    }
    if (e.MESSAGING_EMAIL_PROVIDER === 'resend' && !(e.RESEND_API_KEY && e.MESSAGING_EMAIL_FROM)) {
      ctx.addIssue({ code: 'custom', path: ['MESSAGING_EMAIL_PROVIDER'], message: 'MESSAGING_EMAIL_PROVIDER=resend needs RESEND_API_KEY and MESSAGING_EMAIL_FROM' });
    }
    // In production a "test" sender would record messages as sent while customers get nothing.
    if (e.NODE_ENV === 'production' && (e.MESSAGING_EMAIL_PROVIDER === 'test' || e.MESSAGING_SMS_PROVIDER === 'test')) {
      ctx.addIssue({ code: 'custom', path: ['MESSAGING_EMAIL_PROVIDER'], message: 'Production sends real messages: use MESSAGING_EMAIL_PROVIDER=resend (or off) and MESSAGING_SMS_PROVIDER=off' });
    }
    // Links in messages must open on a customer's phone.
    if (isDeployed(e.NODE_ENV)) {
      for (const [key, value] of [['TRACK_URL_TEMPLATE', e.TRACK_URL_TEMPLATE], ['STAFF_APP_URL', e.STAFF_APP_URL]] as const) {
        let url: URL | null = null;
        try {
          url = new URL(value.replace('{token}', 'x'));
        } catch {
          // reported below
        }
        if (!url || url.protocol !== 'https:' || url.hostname === 'localhost') {
          ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be a public https address on a deployment` });
        }
      }
    }
    const tls = databaseTlsProblem(e.NODE_ENV, e.DATABASE_URL, e.DATABASE_SSL_CA);
    if (tls) ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: tls });
    // The default secret is public (it is in the source), so anyone could sign test webhooks on a deployment.
    if (isDeployed(e.NODE_ENV) && e.PAYMENTS_PROVIDER === 'test' && e.TEST_PAYMENTS_WEBHOOK_SECRET === LOCAL_TEST_WEBHOOK_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['TEST_PAYMENTS_WEBHOOK_SECRET'], message: 'A deployment using the test payments provider needs its own TEST_PAYMENTS_WEBHOOK_SECRET' });
    }
  });
export type WorkerConfig = z.infer<typeof WorkerConfig>;

export function loadConfig(env: Record<string, string | undefined>): WorkerConfig {
  const r = WorkerConfig.safeParse(env);
  if (!r.success) throw new Error(`Invalid worker configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return r.data;
}
