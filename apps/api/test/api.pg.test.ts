/**
 * The whole API against real Postgres: HTTP → access pipeline → module → row-level security → events.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Customer, CustomerDetail, CustomerPage, ProblemDetails } from '@lugsy/contracts';
import { createPgTenancy } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { fixture, headers, ids, makeTestApp } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
beforeAll(() => seedFixture(owner, fixture));

const { app } = makeTestApp({ tenancy: createPgTenancy(owner, { allowPrivilegedLogin: true }), limits: { ipPerMinute: 10_000, userPerMinute: 10_000 } });

type Who = 'owner' | 'tech' | 'stranger';
const send = (method: string, path: string, who: Who, orgId: string, body?: unknown, key?: string) =>
  app.request(path, {
    method,
    headers: headers(who, orgId, key ? { 'idempotency-key': key } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const codeOf = async (res: Response) => ProblemDetails.parse(await res.json()).code;
const count = async (sql: string, values: unknown[]) => (await owner.query<{ n: number }>(sql, values)).rows[0]?.n;

const address = { line1: '88 Harbor St', city: 'Boston', region: 'MA', postalCode: '02210', country: 'US' };

describe('customers through the API', () => {
  it('books a customer, vehicle and location, and reads them back', async () => {
    const created = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Jordan Kim', phone: '+16175550142' }, 'flow-0000001');
    expect(created.status).toBe(201);
    const c = Customer.parse(await created.json());

    const v = await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { year: 2019, make: 'Honda', model: 'CR-V', frontTireSize: '235/65R17' }, 'flow-0000002');
    expect(v.status).toBe(201);
    const l = await send('POST', `/v1/customers/${c.id}/locations`, 'owner', ids.fleet, { label: 'Work', address, lat: 42.3505, lng: -71.0446 }, 'flow-0000003');
    expect(l.status).toBe(201);

    const detail = CustomerDetail.parse(await (await send('GET', `/v1/customers/${c.id}`, 'owner', ids.fleet)).json());
    expect(detail.vehicles[0]).toMatchObject({ make: 'Honda', frontTireSize: '235/65R17' });
    expect(detail.locations[0]).toMatchObject({ label: 'Work', lat: 42.3505, lng: -71.0446 });
  });

  it('creates once for a retried request, and refuses the key for a different one', async () => {
    const body = { name: 'Retry Riley', email: 'riley@retry.test' };
    const a = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, body, 'retry-0000001')).json());
    const again = await send('POST', '/v1/customers', 'owner', ids.fleet, body, 'retry-0000001');
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(Customer.parse(await again.json()).id).toBe(a.id);
    expect(await count("select count(*)::int as n from booking.customers where email = 'riley@retry.test'", [])).toBe(1);
    expect(await count("select count(*)::int as n from core.event_log where aggregate_id = $1", [a.id])).toBe(1);

    const other = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Someone Else' }, 'retry-0000001');
    expect(other.status).toBe(422);
    expect(await codeOf(other)).toBe('request.idempotency_key_reused');
  });

  it('creates once when two identical requests arrive together', async () => {
    const body = { name: 'Twin Request', email: 'twin@race.test' };
    const [r1, r2] = await Promise.all([
      send('POST', '/v1/customers', 'owner', ids.fleet, body, 'race-00000001'),
      send('POST', '/v1/customers', 'owner', ids.fleet, body, 'race-00000001'),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(Customer.parse(await r1.json()).id).toBe(Customer.parse(await r2.json()).id);
    expect(await count("select count(*)::int as n from booking.customers where email = 'twin@race.test'", [])).toBe(1);
  });

  it('refuses a stale update with 409 and accepts the current version', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Versioned Val' }, 'ver-00000001')).json());
    const ok = await send('PATCH', `/v1/customers/${c.id}`, 'owner', ids.fleet, { version: 1, marketingOk: true }, 'ver-00000002');
    expect(Customer.parse(await ok.json())).toMatchObject({ version: 2, marketingOk: true });
    const stale = await send('PATCH', `/v1/customers/${c.id}`, 'owner', ids.fleet, { version: 1, name: 'Val' }, 'ver-00000003');
    expect(stale.status).toBe(409);
    expect(await codeOf(stale)).toBe('customer.version_conflict');
  });

  it('lets a technician read customers but not create them', async () => {
    const list = await send('GET', '/v1/customers?limit=5', 'tech', ids.fleet);
    expect(list.status).toBe(200);
    expect(CustomerPage.parse(await list.json()).items.length).toBeGreaterThan(0);
    const create = await send('POST', '/v1/customers', 'tech', ids.fleet, { name: 'Nope' }, 'tech-00000001');
    expect(create.status).toBe(403);
    expect(await codeOf(create)).toBe('auth.permission_denied');
  });

  it('answers 404 for another organization’s customer, the same as a missing one', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Alpha Only' }, 'iso-00000001')).json());
    const fromSolo = await send('GET', `/v1/customers/${c.id}`, 'owner', ids.solo);
    expect(fromSolo.status).toBe(404);
    expect(await codeOf(fromSolo)).toBe('customer.not_found');
    const vehicle = await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.solo, { make: 'Ford' }, 'iso-00000002');
    expect(vehicle.status).toBe(404);
  });

  it('rejects malformed details with the field that is wrong', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Valid Vic' }, 'bad-00000001')).json());
    const res = await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { frontTireSize: '225-65-17' }, 'bad-00000002');
    expect(res.status).toBe(422);
    expect(ProblemDetails.parse(await res.json()).detail).toContain('body.frontTireSize');
    const phone = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Bad Phone', phone: '617-555-0100' }, 'bad-00000003');
    expect(ProblemDetails.parse(await phone.json()).detail).toContain('E.164');
  });
});
