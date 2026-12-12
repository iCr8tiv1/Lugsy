import { z } from 'zod';

/** Runtime settings, read once from the environment at start-up. Secrets come only from here. */
export const ApiConfig = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    /** Must log in as lugsy_api. The API refuses superuser or RLS-bypassing logins. */
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgres:// URL'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    AUTH_ISSUER: z.url(),
    AUTH_AUDIENCE: z.string().min(1).default('authenticated'),
    AUTH_JWKS_URL: z.url().optional(),
    AUTH_JWT_SECRET: z.string().min(32).optional(),
    RATE_LIMIT_IP_PER_MINUTE: z.coerce.number().int().min(1).default(120),
    RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().int().min(1).default(600),
    TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    /** Online bookings one address may start per minute: each holds a window, so this is kept low. */
    RATE_LIMIT_BOOKINGS_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(3),
    NODE_ENV: z.string().default('development'),
    /** Offers the in-memory test distributor outside production (never in production). */
    ENABLE_TEST_DISTRIBUTOR: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    /** 'stripe' in production; 'test' (no real money) for development. */
    PAYMENTS_PROVIDER: z.enum(['stripe', 'test']).default('test'),
    STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
    STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
    TEST_PAYMENTS_WEBHOOK_SECRET: z.string().min(16).default('whsec_local_development_only'),
  })
  .refine((e) => e.PAYMENTS_PROVIDER !== 'test' || e.NODE_ENV !== 'production', {
    message: 'The test payments provider cannot run in production; set PAYMENTS_PROVIDER=stripe',
  })
  .refine((e) => e.PAYMENTS_PROVIDER !== 'stripe' || (Boolean(e.STRIPE_SECRET_KEY) && Boolean(e.STRIPE_WEBHOOK_SECRET)), {
    message: 'PAYMENTS_PROVIDER=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET',
  })
  .refine((e) => Boolean(e.AUTH_JWKS_URL) !== Boolean(e.AUTH_JWT_SECRET), {
    message: 'Set exactly one of AUTH_JWKS_URL or AUTH_JWT_SECRET',
  });
export type ApiConfig = z.infer<typeof ApiConfig>;

export function loadConfig(env: Record<string, string | undefined>): ApiConfig {
  const r = ApiConfig.safeParse(env);
  if (!r.success) {
    throw new Error(`Invalid API configuration: ${r.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ')}`);
  }
  return r.data;
}
