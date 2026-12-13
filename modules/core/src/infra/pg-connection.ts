/**
 * How the API and workers connect to Postgres outside tests: TLS rules, connect timeouts and a recognisable
 * application name. Pure: it builds the options object for `pg.Pool` and never imports `pg` itself.
 */

/** verified: certificate checked; unverified: encrypted but anyone could pose as the server; off: plain text. */
export type DatabaseTls = 'verified' | 'unverified' | 'off';

const SSL_PARAMS = [
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslcrl',
  'ssl',
  'uselibpqcompat',
] as const;

/** Accepts a PEM pasted with real newlines or with literal \n escapes (single-line variable stores). */
export function normalisePem(pem: string | undefined): string | undefined {
  const value = pem?.trim();
  if (!value) return undefined;
  return value.replace(/\\n/g, '\n');
}

/**
 * The TLS a connection string and optional CA give, following node-postgres: without libpq
 * compatibility, require/prefer/verify-ca are treated as verify-full (checked against the system's
 * CAs); with uselibpqcompat=true, require only encrypts.
 */
export function databaseTls(url: string, sslCa?: string): DatabaseTls {
  if (normalisePem(sslCa)) return 'verified';
  const params = new URL(url).searchParams;
  const mode = params.get('sslmode');
  const libpq = params.get('uselibpqcompat') === 'true';
  if (mode === 'disable') return 'off';
  if (mode === null) return params.get('ssl') === 'true' ? 'verified' : 'off';
  if (mode === 'no-verify') return 'unverified';
  if (mode === 'verify-full') return 'verified';
  if (libpq) return mode === 'verify-ca' ? 'verified' : 'unverified';
  return 'verified';
}

export interface PgConnectionOptions {
  url: string;
  max: number;
  /** PEM of the server's CA (Supabase publishes one per project). When set the certificate is checked. */
  sslCa?: string | undefined;
  applicationName: string;
}

export interface PgPoolOptions {
  connectionString: string;
  max: number;
  application_name: string;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  keepAlive: boolean;
  ssl?: { ca: string; rejectUnauthorized: true };
}

/**
 * Options for `new pg.Pool(...)`. A CA replaces the URL's TLS settings, because pg lets the URL win.
 * Statement, lock and idle-transaction limits are set on the login roles (migrations 0005, 0009), not here.
 */
export function pgPoolOptions(o: PgConnectionOptions): PgPoolOptions {
  const ca = normalisePem(o.sslCa);
  const base = {
    max: o.max,
    application_name: o.applicationName,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
  };
  if (!ca) return { ...base, connectionString: o.url };
  const url = new URL(o.url);
  for (const p of SSL_PARAMS) url.searchParams.delete(p);
  return { ...base, connectionString: url.toString(), ssl: { ca, rejectUnauthorized: true } };
}

/**
 * Reads a CA setting: blank means none; anything else must be a PEM certificate, so a typo or an
 * unresolved placeholder fails at start-up instead of as a TLS error on the first query.
 */
export function readCaSetting(value: string | undefined): { ok: true; pem: string | undefined } | { ok: false } {
  const pem = normalisePem(value);
  if (pem === undefined) return { ok: true, pem: undefined };
  return pem.includes('-----BEGIN CERTIFICATE-----') ? { ok: true, pem } : { ok: false };
}

/** Reads a password setting: surrounding spaces and line breaks (a common paste slip) are dropped; blank means none. */
export function readPasswordSetting(value: string | undefined): string | undefined {
  const password = value?.trim();
  return password ? password : undefined;
}

/** Whether the connection string carries its own password (false for an unparseable URL). */
export function urlHasPassword(url: string): boolean {
  try {
    return new URL(url).password !== '';
  } catch {
    return false;
  }
}

/** Deployments other than local development and tests. */
export function isDeployed(nodeEnv: string): boolean {
  return nodeEnv !== 'development' && nodeEnv !== 'test';
}

/**
 * Why a deployment may not use this connection, or null when it may: every deployment encrypts, and
 * production also checks the server's certificate.
 */
export function databaseTlsProblem(nodeEnv: string, url: string, sslCa?: string): string | null {
  if (!isDeployed(nodeEnv)) return null;
  let tls: DatabaseTls;
  try {
    tls = databaseTls(url, sslCa);
  } catch {
    return 'DATABASE_URL is not a valid URL (percent-encode special characters in the password)';
  }
  if (tls === 'off')
    return 'DATABASE_URL must use TLS outside development: add sslmode=verify-full and DATABASE_SSL_CA, or sslmode=no-verify for staging';
  if (nodeEnv === 'production' && tls !== 'verified')
    return 'Production must verify the database certificate: set DATABASE_SSL_CA (or sslmode=verify-full with a public CA)';
  return null;
}
