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
