/**
 * Booking against real Postgres: row-level security, events, search, paging and versions.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgTenancy, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { addLocation, addVehicle, cellsFor, createCustomer, getCustomer, listCustomers, updateCustomer } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 4 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const ids = { user: randomUUID(), orgA: randomUUID(), orgB: randomUUID() };
beforeAll(() =>
  seedFixture(owner, {
    users: [{ id: ids.user, displayName: 'Dee Dispatcher' }],
    organizations: [
      { id: ids.orgA, name: 'Alpha', kind: 'fleet_operator', planKey: 'fleet' },
      { id: ids.orgB, name: 'Bravo', kind: 'solo_operator', planKey: 'solo' },
    ],
    memberships: [
      { orgId: ids.orgA, userId: ids.user, roleKeys: ['dispatcher'] },
      { orgId: ids.orgB, userId: ids.user, roleKeys: ['owner'] },
    ],
  }),
);

const inOrg = <T>(orgId: string, fn: (tx: Tx) => Promise<T>) =>
  tenancy.forOrg({ userId: ids.user, orgId, correlationId: randomUUID() }, (s) => fn(s.tx));
const eventsFor = async (aggregateId: string) =>
  (await owner.query('select org_id, event_type, payload, actor_user_id from core.event_log where aggregate_id = $1 order by id', [aggregateId])).rows;

const address = { line1: '1450 Oak Ridge Dr', city: 'Boston', region: 'MA', postalCode: '02118', country: 'US' };

describe('customers', () => {
  it('creates a customer, normalizes email, and emits an event with no personal details', async () => {
    const c = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Maria Lopez', email: 'Maria@Example.TEST', phone: '+16175550123', marketingOk: true }));
    expect(c).toMatchObject({ name: 'Maria Lopez', email: 'maria@example.test', phone: '+16175550123', marketingOk: true, version: 1 });
    const events = await eventsFor(c.id);
    expect(events).toEqual([
      { org_id: ids.orgA, event_type: 'customer.created', payload: { customerId: c.id, hasEmail: true, hasPhone: true, marketingOk: true }, actor_user_id: ids.user },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Maria|example|6175550123/i);
  });

  it('lists newest first, pages with a cursor, and searches name, email and phone', async () => {
    const made: string[] = [];
    for (const [name, email, phone] of [
      ['Zed Paging One', 'zed1@paging.test', '+12025550101'],
      ['Zed Paging Two', 'zed2@paging.test', '+12025550102'],
      ['Zed Paging Three', null, '+12025550103'],
    ] as const) {
      made.push((await inOrg(ids.orgA, (tx) => createCustomer(tx, { name, email, phone, marketingOk: false }))).id);
    }
    const p1 = await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: 'zed paging', limit: 2 }));
    expect(p1.items.map((c) => c.id)).toEqual([made[2], made[1]]);
    expect(p1.nextCursor).toBe(made[1]);
    const p2 = await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: 'zed paging', limit: 2, cursor: p1.nextCursor ?? undefined }));
    expect(p2.items.map((c) => c.id)).toEqual([made[0]]);
    expect(p2.nextCursor).toBeNull();

    expect((await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: 'ZED2@', limit: 10 }))).items.map((c) => c.id)).toEqual([made[1]]);
    expect((await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: '(202) 555-0103', limit: 10 }))).items.map((c) => c.id)).toEqual([made[2]]);
    expect((await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: '%', limit: 10 }))).items).toEqual([]);
  });

  it('updates with the current version, refuses a stale one, and reports what changed', async () => {
    const c = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Sam Patel', email: 'sam@patel.test', marketingOk: false }));
    const updated = await inOrg(ids.orgA, (tx) => updateCustomer(tx, c.id, { version: 1, email: null, phone: '+16175550199' }));
    expect(updated.ok && updated.customer).toMatchObject({ email: null, phone: '+16175550199', version: 2, name: 'Sam Patel' });

    const stale = await inOrg(ids.orgA, (tx) => updateCustomer(tx, c.id, { version: 1, name: 'Samuel Patel' }));
    expect(stale).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 2 });
    expect(await inOrg(ids.orgA, (tx) => updateCustomer(tx, randomUUID(), { version: 1, name: 'x' }))).toEqual({ ok: false, reason: 'not_found' });

    const events = await eventsFor(c.id);
    expect(events.map((e) => e.event_type)).toEqual(['customer.created', 'customer.updated']);
    expect(events[1]?.payload).toEqual({ customerId: c.id, version: 2, changed: ['email', 'phone'] });
  });
});

describe('vehicles and locations', () => {
  it('adds them, returns them with the customer, and keeps coordinates and the H3 cell', async () => {
    const c = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Ana Ruiz', marketingOk: false }));
    const v = await inOrg(ids.orgA, (tx) =>
      addVehicle(tx, c.id, { year: 2021, make: 'Toyota', model: 'RAV4', vin: '2t3p1rfv8mw123456', plate: 'abc1234', frontTireSize: '225/65R17', rearTireSize: '225/65R17' }),
    );
    expect(v).toMatchObject({ vin: '2T3P1RFV8MW123456', plate: 'ABC1234', frontTireSize: '225/65R17', rearTireSize: null });

    const loc = await inOrg(ids.orgA, (tx) => addLocation(tx, c.id, { label: 'Home', address, lat: 42.3601, lng: -71.0589, siteNotes: 'Gate code 4412' }));
    expect(loc).toMatchObject({ lat: 42.3601, lng: -71.0589, h3r9: cellsFor(42.3601, -71.0589).h3r9, label: 'Home' });

    const detail = await inOrg(ids.orgA, (tx) => getCustomer(tx, c.id));
    expect(detail?.vehicles.map((x) => x.id)).toEqual([v?.id]);
    expect(detail?.locations[0]?.address).toEqual(address);

    const vEvents = await eventsFor(v?.id ?? '');
    expect(vEvents[0]?.payload).toEqual({ customerId: c.id, vehicleId: v?.id, year: 2021, make: 'Toyota', model: 'RAV4', hasTireSize: true });
    const lEvents = await eventsFor(loc?.id ?? '');
    expect(lEvents[0]?.payload).toEqual({ customerId: c.id, locationId: loc?.id, h3r7: cellsFor(42.3601, -71.0589).h3r7 });
    expect(JSON.stringify([vEvents, lEvents])).not.toMatch(/2T3P1RFV8MW123456|ABC1234|Oak Ridge|4412/);
  });
});

describe('isolation', () => {
  it('keeps one organization’s customers invisible and untouchable to another', async () => {
    const c = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Private To Alpha', marketingOk: false }));
    expect(await inOrg(ids.orgB, (tx) => getCustomer(tx, c.id))).toBeNull();
    expect((await inOrg(ids.orgB, (tx) => listCustomers(tx, { search: 'private to alpha', limit: 10 }))).items).toEqual([]);
    expect(await inOrg(ids.orgB, (tx) => updateCustomer(tx, c.id, { version: 1, name: 'Hijacked' }))).toEqual({ ok: false, reason: 'not_found' });
    expect(await inOrg(ids.orgB, (tx) => addVehicle(tx, c.id, { make: 'Ford' }))).toBeNull();
    expect(await inOrg(ids.orgB, (tx) => addLocation(tx, c.id, { address, lat: 1, lng: 1 }))).toBeNull();
    expect((await owner.query('select name, version from booking.customers where id = $1', [c.id])).rows[0]).toEqual({ name: 'Private To Alpha', version: 1 });
  });

  it('rolls the change back when the transaction fails, event included', async () => {
    let createdId = '';
    await expect(
      inOrg(ids.orgA, async (tx) => {
        createdId = (await createCustomer(tx, { name: 'Never Saved', marketingOk: false })).id;
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect((await owner.query('select count(*)::int as n from booking.customers where id = $1', [createdId])).rows[0]?.n).toBe(0);
    expect(await eventsFor(createdId)).toEqual([]);
  });
});
