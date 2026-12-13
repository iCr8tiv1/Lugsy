/**
 * Booking against real Postgres: row-level security, events, search, paging, versions,
 * duplicates, corrections and erasure.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgTenancy, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import {
  addLocation,
  addVehicle,
  cellsFor,
  createCustomer,
  eraseCustomer,
  getCustomer,
  jobListLabels,
  listCustomers,
  removeLocation,
  removeVehicle,
  updateCustomer,
  updateLocation,
  updateVehicle,
} from '../src/public';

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

const correlationId = randomUUID();
const inOrg = <T>(orgId: string, fn: (tx: Tx) => Promise<T>, cid: string = randomUUID()) =>
  tenancy.forOrg({ userId: ids.user, orgId, correlationId: cid }, (s) => fn(s.tx));
const eventsFor = async (aggregateId: string) =>
  (await owner.query('select org_id, event_type, payload, actor_user_id, actor_kind, correlation_id from core.event_log where aggregate_id = $1 order by id', [aggregateId])).rows;

/** Creates a customer (no duplicate check) and returns it. */
async function make(orgId: string, input: { name: string; email?: string | null; phone?: string | null; marketingOk?: boolean }) {
  const r = await inOrg(orgId, (tx) => createCustomer(tx, { marketingOk: false, allowDuplicate: true, ...input }));
  if (!r.ok) throw new Error('unexpected duplicate');
  return r.customer;
}
const search = (orgId: string, term: string, limit = 10) => inOrg(orgId, (tx) => listCustomers(tx, { search: term, limit })).then((p) => p.items.map((c) => c.id));

const address = { line1: '1450 Oak Ridge Dr', city: 'Boston', region: 'MA', postalCode: '02118', country: 'US' };

describe('customers', () => {
  it('creates a customer, normalizes email, and emits a traceable event with no personal details', async () => {
    const r = await inOrg(
      ids.orgA,
      (tx) => createCustomer(tx, { name: 'Maria Lopez', email: 'Maria@Example.TEST', phone: '+16175550123', marketingOk: true, allowDuplicate: false }),
      correlationId,
    );
    if (!r.ok) throw new Error('expected a new customer');
    expect(r.customer).toMatchObject({ name: 'Maria Lopez', email: 'maria@example.test', phone: '+16175550123', marketingOk: true, textsOk: false, version: 1, erasedAt: null });
    const events = await eventsFor(r.customer.id);
    expect(events).toEqual([
      {
        org_id: ids.orgA,
        event_type: 'customer.created',
        payload: { customerId: r.customer.id, hasEmail: true, hasPhone: true, marketingOk: true, textsOk: false },
        actor_user_id: ids.user,
        actor_kind: 'user',
        correlation_id: correlationId,
      },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Maria|example|6175550123/i);
  });

  it('points to an existing customer with the same phone or email instead of creating a duplicate', async () => {
    const first = await make(ids.orgA, { name: 'Dana Duplicate', email: 'dana@dupe.test', phone: '+13125550111' });
    const byEmail = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Dana D', email: 'DANA@dupe.test', marketingOk: false, allowDuplicate: false }));
    expect(byEmail).toEqual({ ok: false, reason: 'possible_duplicate', existing: [first.id] });
    const byPhone = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Other', phone: '+13125550111', marketingOk: false, allowDuplicate: false }));
    expect(byPhone.ok).toBe(false);
    const allowed = await inOrg(ids.orgA, (tx) => createCustomer(tx, { name: 'Dana Spouse', email: 'dana@dupe.test', marketingOk: false, allowDuplicate: true }));
    expect(allowed.ok).toBe(true);
    // Other organizations' customers never count as duplicates.
    const elsewhere = await inOrg(ids.orgB, (tx) => createCustomer(tx, { name: 'Dana', email: 'dana@dupe.test', marketingOk: false, allowDuplicate: false }));
    expect(elsewhere.ok).toBe(true);
  });

  it('warns when an edit would give a customer another customer’s phone or email', async () => {
    const a = await make(ids.orgA, { name: 'Edit Ed', phone: '+19175550101' });
    const b = await make(ids.orgA, { name: 'Edit Edna', email: 'edna@edit.test' });
    expect(await inOrg(ids.orgA, (tx) => updateCustomer(tx, b.id, { version: 1, phone: '+19175550101' }))).toEqual({ ok: false, reason: 'possible_duplicate', existing: [a.id] });
    // Re-saving a customer's own details is not a duplicate of itself.
    expect((await inOrg(ids.orgA, (tx) => updateCustomer(tx, a.id, { version: 1, phone: '+19175550101', name: 'Edward' }))).ok).toBe(true);
    const anyway = await inOrg(ids.orgA, (tx) => updateCustomer(tx, b.id, { version: 1, phone: '+19175550101', allowDuplicate: true }));
    expect(anyway.ok).toBe(true);
  });

  it('pages newest first with a cursor', async () => {
    const made = [];
    for (const n of ['One', 'Two', 'Three']) made.push((await make(ids.orgA, { name: `Pagina ${n}` })).id);
    const p1 = await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: 'pagina', limit: 2 }));
    expect(p1.items.map((c) => c.id)).toEqual([made[2], made[1]]);
    const p2 = await inOrg(ids.orgA, (tx) => listCustomers(tx, { search: 'pagina', limit: 2, cursor: p1.nextCursor ?? undefined }));
    expect(p2.items.map((c) => c.id)).toEqual([made[0]]);
    expect(p2.nextCursor).toBeNull();
  });

  it('finds customers by the start of any name word, the email, or the phone digits', async () => {
    const c = await make(ids.orgA, { name: "Siobhan O'Brien-Keller", email: 'sob.keller@mail.test', phone: '+16175550142' });
    for (const term of ['siob', 'obri', 'obrien', 'kell', "o'brien", 'siobhan keller', 'sob.keller@', '6175550142', '(617) 555-0142', '+1 617 555', '0142']) {
      expect(await search(ids.orgA, term), term).toContain(c.id);
    }
    for (const term of ['hobhan', 'mail.test', 'siobhan zzz', '%%%']) {
      expect(await search(ids.orgA, term), term).not.toContain(c.id);
    }
    expect(await search(ids.orgB, 'siobhan')).toEqual([]);
  });

  it('keeps search terms in step when a customer changes', async () => {
    const c = await make(ids.orgA, { name: 'Renamed Rita' });
    await inOrg(ids.orgA, (tx) => updateCustomer(tx, c.id, { version: 1, name: 'Rosalind Reyes' }));
    expect(await search(ids.orgA, 'rita')).not.toContain(c.id);
    expect(await search(ids.orgA, 'rosal')).toContain(c.id);
  });

  it('searches through the per-organization index, which row-level security allows', async () => {
    const plan = await tenancy.forOrg({ userId: ids.user, orgId: ids.orgA, correlationId: randomUUID() }, async (s) => {
      await s.tx.query('set local enable_seqscan = off');
      const { rows } = await s.tx.query<{ 'QUERY PLAN': string }>(
        `explain select c.id from booking.customers c
          where c.erased_at is null
            and c.id in (select t.customer_id from booking.customer_search_terms t
                          where t.org_id = (select core.current_org_id()) and t.term ~>=~ 'jo' and t.term ~<~ 'jp')
          order by c.id desc limit 26`,
      );
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('customer_search_terms_lookup_idx');
    expect(plan).toMatch(/Index Cond: \(\(org_id = .*\) AND \(term ~>=~ 'jo'::text\) AND \(term ~<~ 'jp'::text\)\)/);
  });

  it('updates with the current version, refuses a stale one, and reports what changed', async () => {
    const c = await make(ids.orgA, { name: 'Sam Patel', email: 'sam@patel.test' });
    const updated = await inOrg(ids.orgA, (tx) => updateCustomer(tx, c.id, { version: 1, email: null, phone: '+16175550199' }));
    expect(updated.ok && updated.customer).toMatchObject({ email: null, phone: '+16175550199', version: 2, name: 'Sam Patel' });
    expect(await inOrg(ids.orgA, (tx) => updateCustomer(tx, c.id, { version: 1, name: 'Samuel' }))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 2 });
    expect(await inOrg(ids.orgA, (tx) => updateCustomer(tx, randomUUID(), { version: 1, name: 'x' }))).toEqual({ ok: false, reason: 'not_found' });
    expect((await eventsFor(c.id))[1]?.payload).toEqual({ customerId: c.id, version: 2, changed: ['email', 'phone'] });
  });
});

describe('vehicles and locations', () => {
  it('adds them, returns them with the customer, and keeps coordinates and the H3 cell', async () => {
    const c = await make(ids.orgA, { name: 'Ana Ruiz' });
    const v = await inOrg(ids.orgA, (tx) =>
      addVehicle(tx, c.id, { year: 2021, make: 'Toyota', model: 'RAV4', vin: '2t3p1rfv8mw123456', plate: 'abc1234', frontTireSize: '225/65R17', rearTireSize: '225/65R17' }),
    );
    expect(v).toMatchObject({ vin: '2T3P1RFV8MW123456', plate: 'ABC1234', frontTireSize: '225/65R17', rearTireSize: null });
    const loc = await inOrg(ids.orgA, (tx) => addLocation(tx, c.id, { label: 'Home', address, lat: 42.3601, lng: -71.0589, siteNotes: 'Gate code 4412' }));
    expect(loc).toMatchObject({ lat: 42.3601, lng: -71.0589, h3r9: cellsFor(42.3601, -71.0589).h3r9 });
    const detail = await inOrg(ids.orgA, (tx) => getCustomer(tx, c.id));
    expect(detail?.vehicles.map((x) => x.id)).toEqual([v?.id]);
    expect(detail?.locations[0]?.address).toEqual(address);
    expect(JSON.stringify([await eventsFor(v?.id ?? ''), await eventsFor(loc?.id ?? '')])).not.toMatch(/2T3P1RFV8MW123456|ABC1234|Oak Ridge|4412/);
  });

  it('corrects a vehicle with its version and reports which fields changed', async () => {
    const c = await make(ids.orgA, { name: 'Vic Vehicle' });
    const v = await inOrg(ids.orgA, (tx) => addVehicle(tx, c.id, { make: 'Ford', model: 'Escape', frontTireSize: '225/65R17' }));
    if (!v) throw new Error('vehicle');
    const r = await inOrg(ids.orgA, (tx) => updateVehicle(tx, c.id, v.id, { version: 1, frontTireSize: '235/55R18', plate: 'xyz 9' }));
    expect(r.ok && r.value).toMatchObject({ frontTireSize: '235/55R18', plate: 'XYZ 9', version: 2 });
    expect(await inOrg(ids.orgA, (tx) => updateVehicle(tx, c.id, v.id, { version: 1, make: 'Mazda' }))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 2 });
    expect((await eventsFor(v.id))[1]?.payload).toEqual({ customerId: c.id, vehicleId: v.id, version: 2, changed: ['plate', 'frontTireSize'] });
  });

  it('moves a location: new address, point and H3 cell together', async () => {
    const c = await make(ids.orgA, { name: 'Lou Location' });
    const loc = await inOrg(ids.orgA, (tx) => addLocation(tx, c.id, { label: 'Old', address, lat: 42.36, lng: -71.06 }));
    if (!loc) throw new Error('location');
    const moved = { ...address, line1: '1 Main St', city: 'Cambridge', postalCode: '02142' };
    const r = await inOrg(ids.orgA, (tx) => updateLocation(tx, c.id, loc.id, { version: 1, label: null, place: { address: moved, lat: 42.3626, lng: -71.0843 } }));
    expect(r.ok && r.value).toMatchObject({ label: null, address: moved, lat: 42.3626, lng: -71.0843, h3r9: cellsFor(42.3626, -71.0843).h3r9, version: 2 });
    expect((await eventsFor(loc.id))[1]?.payload).toEqual({ customerId: c.id, locationId: loc.id, version: 2, changed: ['label', 'place'], h3r7: cellsFor(42.3626, -71.0843).h3r7 });
  });

  it('removes vehicles and locations from the current list but keeps the rows', async () => {
    const c = await make(ids.orgA, { name: 'Rory Removal' });
    const v = await inOrg(ids.orgA, (tx) => addVehicle(tx, c.id, { make: 'Kia' }));
    const loc = await inOrg(ids.orgA, (tx) => addLocation(tx, c.id, { address, lat: 42.3, lng: -71.1 }));
    expect(await inOrg(ids.orgA, (tx) => removeVehicle(tx, c.id, v?.id ?? ''))).toMatchObject({ id: v?.id });
    expect(await inOrg(ids.orgA, (tx) => removeLocation(tx, c.id, loc?.id ?? ''))).toMatchObject({ id: loc?.id });
    expect(await inOrg(ids.orgA, (tx) => removeVehicle(tx, c.id, v?.id ?? ''))).toBeNull();
    const detail = await inOrg(ids.orgA, (tx) => getCustomer(tx, c.id));
    expect([detail?.vehicles, detail?.locations]).toEqual([[], []]);
    expect((await owner.query('select count(*)::int n from booking.vehicles where id = $1', [v?.id])).rows[0]?.n).toBe(1);
    expect(await inOrg(ids.orgA, (tx) => updateVehicle(tx, c.id, v?.id ?? '', { version: 1, make: 'Hyundai' }))).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('job list labels', () => {
  it('gives each customer’s name and each place’s city, nothing once erased, and nothing to another organization', async () => {
    const c = await make(ids.orgA, { name: 'Lena Label', phone: '+16175550999' });
    const loc = await inOrg(ids.orgA, (tx) => addLocation(tx, c.id, { address, lat: 42.36, lng: -71.06 }));
    if (!loc) throw new Error('location');
    const refs = { customerIds: [c.id], locationIds: [loc.id] };
    const before = await inOrg(ids.orgA, (tx) => jobListLabels(tx, refs));
    expect([before.customers.get(c.id), before.cities.get(loc.id)]).toEqual(['Lena Label', 'Boston']);
    // Labels only: never contact details or the street.
    expect(JSON.stringify([...before.customers, ...before.cities])).not.toMatch(/6175550999|Oak Ridge/);
    const other = await inOrg(ids.orgB, (tx) => jobListLabels(tx, refs));
    expect([other.customers.size, other.cities.size]).toEqual([0, 0]);
    await inOrg(ids.orgA, (tx) => eraseCustomer(tx, c.id));
    const after = await inOrg(ids.orgA, (tx) => jobListLabels(tx, refs));
    expect([after.customers.get(c.id), after.cities.has(loc.id)]).toEqual([null, false]);
  });
});

describe('erasure', () => {
  it('removes personal details everywhere, keeps the anonymous record, and is safe to repeat', async () => {
    const c = await make(ids.orgA, { name: 'Erin Erase', email: 'erin@erase.test', phone: '+16175550777' });
    const v = await inOrg(ids.orgA, (tx) => addVehicle(tx, c.id, { make: 'Subaru', model: 'Outback', year: 2018, vin: 'JF2SJAEC5JH123456', plate: 'ERIN1' }));
    const loc = await inOrg(ids.orgA, (tx) => addLocation(tx, c.id, { label: 'Home', address, lat: 42.36012, lng: -71.05893, siteNotes: 'Blue door' }));
    // A stored API response holding personal details, as the idempotency layer would keep it.
    await inOrg(ids.orgA, (tx) =>
      tx.query("insert into core.idempotency_keys (org_id, key, request_hash, response) values ((select core.current_org_id()), $1, 'h', $2::jsonb)", [
        `erase-${c.id}`,
        JSON.stringify({ status: 201, body: { id: c.id, name: 'Erin Erase', email: 'erin@erase.test' } }),
      ]),
    );

    const erased = await inOrg(ids.orgA, (tx) => eraseCustomer(tx, c.id));
    expect(erased).toMatchObject({ id: c.id, name: 'Erased customer', email: null, phone: null, marketingOk: false });
    expect(erased?.erasedAt).not.toBeNull();

    const db = (sql: string, v: unknown[]) => owner.query(sql, v).then((r) => r.rows[0]);
    expect(await db('select vin, plate, make, model, year, removed_at is not null as removed from booking.vehicles where id = $1', [v?.id])).toEqual({
      vin: null, plate: null, make: 'Subaru', model: 'Outback', year: 2018, removed: true,
    });
    const l = await db('select address, label, site_notes, h3_r9, extensions.st_y(point::extensions.geometry) as lat from booking.locations where id = $1', [loc?.id]);
    expect(l).toMatchObject({ address: {}, label: null, site_notes: null, h3_r9: null });
    expect(Math.abs(l.lat - 42.36012)).toBeLessThan(0.05);
    expect(l.lat).not.toBe(42.36012);
    expect(await db('select count(*)::int n from booking.customer_search_terms where customer_id = $1', [c.id])).toEqual({ n: 0 });
    expect(await db("select response from core.idempotency_keys where key = $1", [`erase-${c.id}`])).toEqual({
      response: { status: 410, body: { status: 410, code: 'customer.erased', title: 'This customer’s details were erased' } },
    });

    expect(await search(ids.orgA, 'erin')).toEqual([]);
    expect((await eventsFor(c.id)).at(-1)).toMatchObject({ event_type: 'customer.erased', payload: { customerId: c.id, vehicles: 1, locations: 1 } });
    expect(await inOrg(ids.orgA, (tx) => updateCustomer(tx, c.id, { version: erased?.version ?? 1, name: 'Back' }))).toEqual({ ok: false, reason: 'erased' });
    expect(await inOrg(ids.orgA, (tx) => addVehicle(tx, c.id, { make: 'Ford' }))).toBeNull();

    const again = await inOrg(ids.orgA, (tx) => eraseCustomer(tx, c.id));
    expect(again?.erasedAt).toBe(erased?.erasedAt);
    expect((await eventsFor(c.id)).filter((e) => e.event_type === 'customer.erased')).toHaveLength(1);
  });
});

describe('isolation', () => {
  it('keeps one organization’s customers invisible and untouchable to another', async () => {
    const c = await make(ids.orgA, { name: 'Private To Alpha' });
    const v = await inOrg(ids.orgA, (tx) => addVehicle(tx, c.id, { make: 'Ford' }));
    expect(await inOrg(ids.orgB, (tx) => getCustomer(tx, c.id))).toBeNull();
    expect(await search(ids.orgB, 'private alpha')).toEqual([]);
    expect(await inOrg(ids.orgB, (tx) => updateCustomer(tx, c.id, { version: 1, name: 'Hijacked' }))).toEqual({ ok: false, reason: 'not_found' });
    expect(await inOrg(ids.orgB, (tx) => addVehicle(tx, c.id, { make: 'Ford' }))).toBeNull();
    expect(await inOrg(ids.orgB, (tx) => updateVehicle(tx, c.id, v?.id ?? '', { version: 1, make: 'Hijacked' }))).toEqual({ ok: false, reason: 'not_found' });
    expect(await inOrg(ids.orgB, (tx) => removeVehicle(tx, c.id, v?.id ?? ''))).toBeNull();
    expect(await inOrg(ids.orgB, (tx) => eraseCustomer(tx, c.id))).toBeNull();
    expect((await owner.query('select name, erased_at from booking.customers where id = $1', [c.id])).rows[0]).toEqual({ name: 'Private To Alpha', erased_at: null });
  });

  it('rolls the change back when the transaction fails, event and search terms included', async () => {
    let createdId = '';
    await expect(
      inOrg(ids.orgA, async (tx) => {
        const r = await createCustomer(tx, { name: 'Never Saved', marketingOk: false, allowDuplicate: true });
        createdId = r.ok ? r.customer.id : '';
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect((await owner.query('select count(*)::int as n from booking.customers where id = $1', [createdId])).rows[0]?.n).toBe(0);
    expect((await owner.query('select count(*)::int as n from booking.customer_search_terms where customer_id = $1', [createdId])).rows[0]?.n).toBe(0);
    expect(await eventsFor(createdId)).toEqual([]);
  });
});
