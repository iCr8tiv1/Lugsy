import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

const db = 'postgres://lugsy_api.ref:pw@pooler.example.com:5432/postgres';
const auth = {
  AUTH_ISSUER: 'https://ref.supabase.co/auth/v1',
  AUTH_JWKS_URL: 'https://ref.supabase.co/auth/v1/.well-known/jwks.json',
};
const s3 = { STORAGE_PROVIDER: 's3', S3_ENDPOINT: 'https://storage.example.com', S3_BUCKET: 'lugsy-media', S3_ACCESS_KEY_ID: 'fixture-key', S3_SECRET_ACCESS_KEY: 'fixture-secret' };
const staging = { ...auth, NODE_ENV: 'staging', TEST_PAYMENTS_WEBHOOK_SECRET: 'whsec_staging_fixture_value', ...s3 };
const stripe = {
  PAYMENTS_PROVIDER: 'stripe',
  STRIPE_SECRET_KEY: ['sk', 'test', 'fixture'].join('_'),
  STRIPE_WEBHOOK_SECRET: ['whsec', 'fixture'].join('_'),
  STRIPE_PUBLISHABLE_KEY: ['pk', 'test', 'fixture'].join('_'),
};

describe('API configuration', () => {
  it('runs locally with defaults and no TLS', () => {
    const c = loadConfig({ DATABASE_URL: db, ...auth });
    expect(c).toMatchObject({
      NODE_ENV: 'development',
      PORT: 8787,
     
      TRUST_PROXY: false,
    });
    expect(c.LUGSY_RELEASE).toBeUndefined();
  });

  it('needs Stripe’s publishable key with its secret key, in the same mode', () => {
    expect(() => loadConfig({ DATABASE_URL: db, ...auth, ...stripe, STRIPE_PUBLISHABLE_KEY: undefined })).toThrow(/STRIPE_PUBLISHABLE_KEY/);
    expect(() => loadConfig({ DATABASE_URL: db, ...auth, ...stripe, STRIPE_PUBLISHABLE_KEY: ['pk', 'live', 'fixture'].join('_') })).toThrow(/both be live keys or both be test keys/);
  });

  it('keeps the test geocoder out of production and checks its centre', () => {
    expect(loadConfig({ DATABASE_URL: db, ...auth, MAPS_TEST_CENTER: '42.35,-71.05' }).MAPS_TEST_CENTER).toBe('42.35,-71.05');
    expect(() => loadConfig({ DATABASE_URL: db, ...auth, MAPS_TEST_CENTER: 'Boston' })).toThrow(/MAPS_TEST_CENTER/);
    expect(() => loadConfig({ DATABASE_URL: db, ...auth, NODE_ENV: 'production', PAYMENTS_PROVIDER: 'stripe', MAPS_PROVIDER: 'test' })).toThrow(/test geocoder/);
    expect(() => loadConfig({ DATABASE_URL: db, ...auth, MAPS_PROVIDER: 'geocodio' })).toThrow(/GEOCODIO_API_KEY/);
    expect(loadConfig({ DATABASE_URL: db, ...auth, MAPS_PROVIDER: 'geocodio', GEOCODIO_API_KEY: 'geocodio-key-value' }).MAPS_PROVIDER).toBe('geocodio');
  });

  it('refuses a deployment that talks to the database in plain text', () => {
    expect(() => loadConfig({ DATABASE_URL: db, ...staging })).toThrow(
      /DATABASE_URL: DATABASE_URL must use TLS/,
    );
    expect(
      loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...staging, LUGSY_RELEASE: 'abc' }).LUGSY_RELEASE,
    ).toBe('abc');
  });

  it('treats an empty CA as none and refuses one that is not a certificate', () => {
    expect(loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...staging, DATABASE_SSL_CA: '' }).DATABASE_SSL_CA).toBeUndefined();
    expect(() => loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...staging, DATABASE_SSL_CA: 'not a cert' })).toThrow(/must be a PEM certificate/);
  });

  it('stops a deployment with no database password before it connects, and trims the password', () => {
    const noPassword = 'postgres://lugsy_api@db.example.com:5432/postgres?sslmode=no-verify';
    expect(() => loadConfig({ DATABASE_URL: noPassword, ...staging })).toThrow(/No database password/);
    expect(() => loadConfig({ DATABASE_URL: noPassword, ...staging, PGPASSWORD: '  \n' })).toThrow(/No database password/);
    expect(loadConfig({ DATABASE_URL: noPassword, ...staging, PGPASSWORD: ' fixtureValue123\n' }).PGPASSWORD).toBe('fixtureValue123');
    expect(loadConfig({ DATABASE_URL: noPassword, ...auth }).PGPASSWORD).toBeUndefined();
  });

  it('refuses the public test webhook secret on a deployment', () => {
    const rest: Record<string, string> = { ...staging };
    delete rest.TEST_PAYMENTS_WEBHOOK_SECRET;
    expect(() => loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...rest })).toThrow(
      /needs its own TEST_PAYMENTS_WEBHOOK_SECRET/,
    );
  });

  it('requires Stripe and a verified certificate in production', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...auth, NODE_ENV: 'production' }),
    ).toThrow(/test payments provider cannot run in production/);
    expect(() =>
      loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...auth, NODE_ENV: 'production', ...stripe, ...s3 }),
    ).toThrow(/verify the database certificate/);
    const pem = '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----';
    expect(
      loadConfig({ DATABASE_URL: db, DATABASE_SSL_CA: pem, ...auth, NODE_ENV: 'production', ...stripe, ...s3 })
        .PAYMENTS_PROVIDER,
    ).toBe('stripe');
  });

  it('takes exact https origins for browser apps, and plain http only for localhost', () => {
    expect(loadConfig({ DATABASE_URL: db, ...auth }).CORS_ORIGINS).toEqual([]);
    expect(loadConfig({ DATABASE_URL: db, ...auth, CORS_ORIGINS: ' https://tech.lugsy.app, http://localhost:5173 ' }).CORS_ORIGINS).toEqual(['https://tech.lugsy.app', 'http://localhost:5173']);
    for (const bad of ['http://tech.lugsy.app', 'https://tech.lugsy.app/', 'https://*.lugsy.app', 'tech.lugsy.app']) {
      expect(() => loadConfig({ DATABASE_URL: db, ...auth, CORS_ORIGINS: bad })).toThrow(/CORS_ORIGINS/);
    }
  });

  it('keeps photos in S3-compatible storage on a deployment', () => {
    expect(() => loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, ...staging, STORAGE_PROVIDER: 'memory' })).toThrow(/keeps photos in S3-compatible storage/);
    expect(loadConfig({ DATABASE_URL: db, ...auth }).STORAGE_PROVIDER).toBe('memory');
  });
});
