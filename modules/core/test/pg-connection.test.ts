import { describe, expect, it } from 'vitest';
import { databaseTls, databaseTlsProblem, isDeployed, normalisePem, pgPoolOptions, readCaSetting, readPasswordSetting, urlHasPassword } from '../src/public';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIfixture\n-----END CERTIFICATE-----';
const base = 'postgres://lugsy_api.ref:pw@pooler.example.com:5432/postgres';

describe('database TLS', () => {
  it('classifies connection strings the way node-postgres treats them', () => {
    expect(databaseTls(base)).toBe('off');
    expect(databaseTls(`${base}?sslmode=disable`)).toBe('off');
    expect(databaseTls(`${base}?sslmode=disable&ssl=true`)).toBe('off');
    expect(databaseTls(`${base}?ssl=true`)).toBe('verified');
    expect(databaseTls(`${base}?sslmode=require`)).toBe('verified');
    expect(databaseTls(`${base}?sslmode=verify-full`)).toBe('verified');
    expect(databaseTls(`${base}?sslmode=no-verify`)).toBe('unverified');
    expect(databaseTls(`${base}?uselibpqcompat=true&sslmode=require`)).toBe('unverified');
    expect(databaseTls(`${base}?uselibpqcompat=true&sslmode=verify-ca`)).toBe('verified');
    expect(databaseTls(base, PEM)).toBe('verified');
    expect(databaseTls(base, '   ')).toBe('off');
  });

  it('lets local development connect without TLS but not a deployment', () => {
    expect(isDeployed('development')).toBe(false);
    expect(isDeployed('test')).toBe(false);
    expect(isDeployed('staging')).toBe(true);
    expect(databaseTlsProblem('development', base)).toBeNull();
    expect(databaseTlsProblem('test', base)).toBeNull();
    expect(databaseTlsProblem('staging', base)).toMatch(/must use TLS/);
    expect(databaseTlsProblem('staging', `${base}?sslmode=no-verify`)).toBeNull();
    expect(databaseTlsProblem('production', `${base}?sslmode=no-verify`)).toMatch(
      /verify the database certificate/,
    );
    expect(databaseTlsProblem('production', base, PEM)).toBeNull();
    expect(databaseTlsProblem('staging', 'postgres://u:pw@host:99999/db')).toMatch(/percent-encode/);
  });

  it('trims a password setting and finds a password in the URL', () => {
    expect(readPasswordSetting('  s3cretValue\n')).toBe('s3cretValue');
    expect(readPasswordSetting(' \n ')).toBeUndefined();
    expect(readPasswordSetting(undefined)).toBeUndefined();
    expect(urlHasPassword(base)).toBe(true);
    expect(urlHasPassword('postgres://lugsy_api@db.example.com:5432/postgres')).toBe(false);
    expect(urlHasPassword('not a url')).toBe(false);
  });

  it('reads a CA setting: blank is none, a PEM is used, anything else is refused', () => {
    expect(readCaSetting(undefined)).toEqual({ ok: true, pem: undefined });
    expect(readCaSetting('  ')).toEqual({ ok: true, pem: undefined });
    expect(readCaSetting(PEM)).toEqual({ ok: true, pem: PEM });
    expect(readCaSetting('${{shared.DATABASE_SSL_CA}}')).toEqual({ ok: false });
  });

  it('accepts a CA pasted on one line with \\n escapes', () => {
    expect(normalisePem(PEM.replace(/\n/g, '\\n'))).toBe(PEM);
    expect(normalisePem('')).toBeUndefined();
    expect(normalisePem(undefined)).toBeUndefined();
  });
});

describe('pool options', () => {
  const common = { max: 5, applicationName: 'lugsy-api', };

  it('passes the URL through and sets timeouts when no CA is given', () => {
    const o = pgPoolOptions({ ...common, url: `${base}?sslmode=no-verify` });
    expect(o).toMatchObject({
      connectionString: `${base}?sslmode=no-verify`,
      max: 5,
      application_name: 'lugsy-api',
      keepAlive: true,
    });
    expect('ssl' in o).toBe(false);
  });

  it('replaces the URL TLS settings with a checked CA, keeping other parameters', () => {
    const o = pgPoolOptions({
      ...common,
      url: `${base}?sslmode=no-verify&uselibpqcompat=true&options=-c%20search_path%3Dpublic`,
      sslCa: PEM.replace(/\n/g, '\\n'),
    });
    expect(o.ssl).toEqual({ ca: PEM, rejectUnauthorized: true });
    const url = new URL(o.connectionString);
    expect(url.searchParams.get('sslmode')).toBeNull();
    expect(url.searchParams.get('uselibpqcompat')).toBeNull();
    expect(url.searchParams.get('options')).toBe('-c search_path=public');
    expect(url.username).toBe('lugsy_api.ref');
  });
});

