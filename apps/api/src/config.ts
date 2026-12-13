import { z } from 'zod';
import { databaseTlsProblem, isDeployed, readCaSetting, readPasswordSetting, urlHasPassword } from '@lugsy/core';

const LOCAL_TEST_WEBHOOK_SECRET = 'whsec_local_development_only';

/** Runtime settings, read once from the environment at start-up. Secrets come only from here. */
export const ApiConfig = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    /** Must log in as lugsy_api. The API refuses superuser or RLS-bypassing logins. */
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgres:// URL'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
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
    /** The build being run (a commit id); reported by /health so a deploy can be confirmed. */
    LUGSY_RELEASE: z.string().max(64).optional(),
    AUTH_ISSUER: z.url(),
    AUTH_AUDIENCE: z.string().min(1).default('authenticated'),
    AUTH_JWKS_URL: z.url().optional(),
    AUTH_JWT_SECRET: z.string().min(32).optional(),
    RATE_LIMIT_IP_PER_MINUTE: z.coerce.number().int().min(1).default(120),
    RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().int().min(1).default(600),
    TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    /** Online bookings one address may start per minute: each holds a window, so this is kept low. */
    RATE_LIMIT_BOOKINGS_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(3),
    RATE_LIMIT_GEOCODES_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(20),
    /**
     * Web apps on other addresses that may call the API from a browser (the technician app, the
     * console), comma-separated, exact origins. Plain http only for localhost. Empty: none.
     */
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((v, ctx) => {
        const origins = v.split(',').map((o) => o.trim()).filter(Boolean);
        for (const o of origins) {
          let u: URL | null = null;
          try {
            u = new URL(o);
          } catch {
            // reported below
          }
          const local = u && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
          if (!u || u.origin !== o || !/^[a-z0-9.-]+$/.test(u.hostname) || (u.protocol !== 'https:' && !(local && u.protocol === 'http:'))) {
            ctx.addIssue({ code: 'custom', message: `CORS_ORIGINS: "${o}" is not an exact https origin like https://tech.lugsy.app` });
          }
        }
        return origins;
      }),
    NODE_ENV: z.string().default('development'),
    /** Offers the in-memory test distributor outside production (never in production). */
    ENABLE_TEST_DISTRIBUTOR: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    /** 'stripe' in production; 'test' (no real money) for development. */
    PAYMENTS_PROVIDER: z.enum(['stripe', 'test']).default('test'),
    STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
    STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
    /** Stripe's publishable key, for the card form on the booking site. Not secret, but must match the secret key's mode. */
    STRIPE_PUBLISHABLE_KEY: z.string().startsWith('pk_').optional(),
    /** Where job photos and signatures are kept: s3 (any S3-compatible service) in deployments, memory locally. */
    STORAGE_PROVIDER: z.enum(['memory', 's3']).default('memory'),
    S3_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().min(1).default('auto'),
    S3_BUCKET: z.string().min(1).optional(),
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    TEST_PAYMENTS_WEBHOOK_SECRET: z.string().min(16).default(LOCAL_TEST_WEBHOOK_SECRET),
    /** Address lookup for the booking site: 'geocodio' with its key; unset means 'test' (made-up points) outside production and 'off' in production. */
    MAPS_PROVIDER: z.enum(['test', 'off', 'geocodio']).optional(),
    /** Geocodio's key, when MAPS_PROVIDER=geocodio. Secret. */
    GEOCODIO_API_KEY: z.string().trim().min(10).optional(),
    /** "lat,lng" the test geocoder spreads addresses around. */
    MAPS_TEST_CENTER: z.string().regex(/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/).optional(),
  })
  .refine((e) => e.MAPS_PROVIDER !== 'geocodio' || Boolean(e.GEOCODIO_API_KEY), {
    message: 'MAPS_PROVIDER=geocodio needs GEOCODIO_API_KEY',
  })
  .refine((e) => e.MAPS_PROVIDER !== 'test' || e.NODE_ENV !== 'production', {
    message: 'The test geocoder cannot run in production; leave MAPS_PROVIDER unset or set it to off',
  })
  .refine((e) => e.PAYMENTS_PROVIDER !== 'test' || e.NODE_ENV !== 'production', {
    message: 'The test payments provider cannot run in production; set PAYMENTS_PROVIDER=stripe',
  })
  .refine((e) => e.PAYMENTS_PROVIDER !== 'stripe' || (Boolean(e.STRIPE_SECRET_KEY) && Boolean(e.STRIPE_WEBHOOK_SECRET) && Boolean(e.STRIPE_PUBLISHABLE_KEY)), {
    message: 'PAYMENTS_PROVIDER=stripe needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and STRIPE_PUBLISHABLE_KEY',
  })
  .refine((e) => !e.STRIPE_SECRET_KEY || !e.STRIPE_PUBLISHABLE_KEY || e.STRIPE_SECRET_KEY.startsWith('sk_live_') === e.STRIPE_PUBLISHABLE_KEY.startsWith('pk_live_'), {
    message: 'STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY must both be live keys or both be test keys',
  })
  .refine((e) => Boolean(e.AUTH_JWKS_URL) !== Boolean(e.AUTH_JWT_SECRET), {
    message: 'Set exactly one of AUTH_JWKS_URL or AUTH_JWT_SECRET',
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
    const tls = databaseTlsProblem(e.NODE_ENV, e.DATABASE_URL, e.DATABASE_SSL_CA);
    if (tls) ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: tls });
    // The default secret is public (it is in the source), so anyone could sign test webhooks on a deployment.
    if (isDeployed(e.NODE_ENV) && e.PAYMENTS_PROVIDER === 'test' && e.TEST_PAYMENTS_WEBHOOK_SECRET === LOCAL_TEST_WEBHOOK_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['TEST_PAYMENTS_WEBHOOK_SECRET'], message: 'A deployment using the test payments provider needs its own TEST_PAYMENTS_WEBHOOK_SECRET' });
    }
  });
export type ApiConfig = z.infer<typeof ApiConfig>;

export function loadConfig(env: Record<string, string | undefined>): ApiConfig {
  const r = ApiConfig.safeParse(env);
  if (!r.success) {
    throw new Error(`Invalid API configuration: ${r.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ')}`);
  }
  return r.data;
}
