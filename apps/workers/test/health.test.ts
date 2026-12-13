import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startHealthServer, workerHealth, type WorkerHealth } from '../src/health';
import { loadConfig } from '../src/config';

describe('worker health', () => {
  it('is ok while the relay passes and stalled after the limit', () => {
    expect(workerHealth(1_000, 61_000, 120)).toEqual({ status: 'ok', secondsSinceRelayPass: 60 });
    expect(workerHealth(1_000, 121_000, 120)).toEqual({ status: 'ok', secondsSinceRelayPass: 120 });
    expect(workerHealth(1_000, 122_000, 120, 'abc123')).toEqual({
      status: 'stalled',
      secondsSinceRelayPass: 121,
      release: 'abc123',
    });
  });

  describe('server', () => {
    let server: Server | undefined;
    afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

    const start = async (health: () => WorkerHealth) => {
      server = startHealthServer(0, health);
      await new Promise((resolve) => server!.once('listening', resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };

    it('answers 200 when healthy, 503 when stalled, 404 elsewhere', async () => {
      let status: WorkerHealth['status'] = 'ok';
      const url = await start(() => ({ status, secondsSinceRelayPass: 3 }));
      const ok = await fetch(`${url}/health`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('cache-control')).toBe('no-store');
      expect(await ok.json()).toEqual({ status: 'ok', secondsSinceRelayPass: 3 });
      status = 'stalled';
      expect((await fetch(`${url}/health?x=1`)).status).toBe(503);
      expect((await fetch(`${url}/`)).status).toBe(404);
      expect((await fetch(`${url}/health`, { method: 'POST' })).status).toBe(404);
    });
  });
});

describe('worker configuration', () => {
  const db = 'postgres://lugsy_workers.ref:pw@pooler.example.com:5432/postgres';
  // Storage, and the public links every deployment's messages need.
const s3 = { STORAGE_PROVIDER: 's3', S3_ENDPOINT: 'https://storage.example.com', S3_BUCKET: 'lugsy-media', S3_ACCESS_KEY_ID: 'fixture-key', S3_SECRET_ACCESS_KEY: 'fixture-secret' , TRACK_URL_TEMPLATE: 'https://track.example.com/#{token}', STAFF_APP_URL: 'https://tech.example.com' };

  it('runs locally with defaults and no TLS', () => {
    const c = loadConfig({ DATABASE_URL: db });
    expect(c).toMatchObject({
      NODE_ENV: 'development',
     
      HEALTH_MAX_RELAY_AGE_SECONDS: 120,
    });
    expect(c.PORT).toBeUndefined();
  });

  it('refuses a deployment without TLS or with the public test webhook secret', () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: db,
        NODE_ENV: 'staging',
        TEST_PAYMENTS_WEBHOOK_SECRET: 'whsec_staging_fixture_value',
        ...s3,
      }),
    ).toThrow(/must use TLS/);
    expect(() => loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, NODE_ENV: 'staging', ...s3 })).toThrow(
      /TEST_PAYMENTS_WEBHOOK_SECRET/,
    );
    const c = loadConfig({
      DATABASE_URL: `${db}?sslmode=no-verify`,
      NODE_ENV: 'staging',
      TEST_PAYMENTS_WEBHOOK_SECRET: 'whsec_staging_fixture_value',
      PORT: '8080',
      ...s3,
    });
    expect(c.PORT).toBe(8080);
  });

  it('stops a deployment with no database password before it connects', () => {
    const noPassword = 'postgres://lugsy_workers@db.example.com:5432/postgres?sslmode=no-verify';
    const staging = { NODE_ENV: 'staging', TEST_PAYMENTS_WEBHOOK_SECRET: 'whsec_staging_fixture_value', ...s3 };
    expect(() => loadConfig({ DATABASE_URL: noPassword, ...staging })).toThrow(/No database password/);
    expect(loadConfig({ DATABASE_URL: noPassword, ...staging, PGPASSWORD: 'fixtureValue123 ' }).PGPASSWORD).toBe('fixtureValue123');
  });

  it('requires a verified certificate in production', () => {
    const stripe = {
      PAYMENTS_PROVIDER: 'stripe',
      STRIPE_SECRET_KEY: ['sk', 'test', 'fixture'].join('_'),
      STRIPE_WEBHOOK_SECRET: ['whsec', 'fixture'].join('_'),
      MESSAGING_EMAIL_PROVIDER: 'off',
      MESSAGING_SMS_PROVIDER: 'off',
    };
    expect(() =>
      loadConfig({ DATABASE_URL: `${db}?sslmode=no-verify`, NODE_ENV: 'production', ...stripe, ...s3 }),
    ).toThrow(/verify the database certificate/);
    expect(
      loadConfig({
        DATABASE_URL: db,
        NODE_ENV: 'production',
        DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\\nX\\n-----END CERTIFICATE-----',
        ...stripe,
        ...s3,
      }).NODE_ENV,
    ).toBe('production');
  });

  it('keeps photos in S3-compatible storage on a deployment, with every setting it needs', () => {
    const base = { DATABASE_URL: `${db}?sslmode=no-verify`, NODE_ENV: 'staging', TEST_PAYMENTS_WEBHOOK_SECRET: 'whsec_staging_fixture_value' };
    expect(() => loadConfig(base)).toThrow(/keeps photos in S3-compatible storage/);
    expect(() => loadConfig({ ...base, STORAGE_PROVIDER: 's3', S3_ENDPOINT: 'https://storage.example.com' })).toThrow(/needs S3_ENDPOINT, S3_BUCKET/);
    expect(loadConfig({ ...base, ...s3 })).toMatchObject({ STORAGE_PROVIDER: 's3', S3_REGION: 'auto', S3_FORCE_PATH_STYLE: true });
    expect(loadConfig({ DATABASE_URL: db }).STORAGE_PROVIDER).toBe('memory');
  });

  it('sends messages through a real provider in production, with public links on any deployment', () => {
    const staging = { DATABASE_URL: `${db}?sslmode=no-verify`, NODE_ENV: 'staging', TEST_PAYMENTS_WEBHOOK_SECRET: 'whsec_staging_fixture_value', ...s3 };
    expect(loadConfig(staging)).toMatchObject({ MESSAGING_EMAIL_PROVIDER: 'test', MESSAGING_SMS_PROVIDER: 'test' });
    expect(() => loadConfig({ ...staging, MESSAGING_EMAIL_PROVIDER: 'resend' })).toThrow(/needs RESEND_API_KEY and MESSAGING_EMAIL_FROM/);
    expect(loadConfig({ ...staging, MESSAGING_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: ['fixture', 'resend', 'value'].join('-'), MESSAGING_EMAIL_FROM: 'notify@example.com' }).MESSAGING_EMAIL_PROVIDER).toBe('resend');
    expect(() => loadConfig({ ...staging, TRACK_URL_TEMPLATE: 'http://localhost:5174/#{token}' })).toThrow(/TRACK_URL_TEMPLATE must be a public https address/);
    expect(() => loadConfig({ ...staging, TRACK_URL_TEMPLATE: 'https://track.example.com/' })).toThrow(/TRACK_URL_TEMPLATE/);
    const production = { DATABASE_URL: db, NODE_ENV: 'production', DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\\nX\\n-----END CERTIFICATE-----', PAYMENTS_PROVIDER: 'stripe', STRIPE_SECRET_KEY: ['sk', 'test', 'fixture'].join('_'), STRIPE_WEBHOOK_SECRET: ['whsec', 'fixture'].join('_'), ...s3 };
    expect(() => loadConfig(production)).toThrow(/Production sends real messages/);
  });
});
