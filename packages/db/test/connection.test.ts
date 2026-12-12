import { describe, expect, it } from 'vitest';
import { runnerConnection } from '../src/migrate';

const url = 'postgres://postgres.ref:pw@pooler.example.com:5432/postgres?sslmode=no-verify';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIfixture\n-----END CERTIFICATE-----';

describe('migration runner connection', () => {
  it('uses the URL as given without a CA', () => {
    expect(runnerConnection(url)).toEqual({ connectionString: url, application_name: 'lugsy-migrate' });
    expect(runnerConnection(url, '  ')).toEqual({ connectionString: url, application_name: 'lugsy-migrate' });
  });

  it('checks the certificate with a CA and drops the URL TLS settings', () => {
    const c = runnerConnection(url, PEM.replace(/\n/g, '\\n'));
    expect(c.ssl).toEqual({ ca: PEM, rejectUnauthorized: true });
    expect(c.connectionString).toBe('postgres://postgres.ref:pw@pooler.example.com:5432/postgres');
  });
});
