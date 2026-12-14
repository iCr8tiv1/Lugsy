/**
 * The vehicle catalog against real Postgres (ADR 0035): the sync as the workers' system role, what
 * companies may read and never write, the vehicle picker and what fits.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgTenancy, createPgWorkerDb, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import {
  catalogSyncDue,
  catalogTire,
  catalogVehicle,
  syncCatalog,
  vehicleChoices,
  vehicleMatches,
  type CatalogImportSource,
  type ImportTire,
  type ImportVehicle,
  type ImportWheel,
} from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const workers = createPgWorkerDb(owner, { allowPrivilegedLogin: true });

const ids = { user: randomUUID(), org: randomUUID() };
beforeAll(() =>
  seedFixture(owner, {
    users: [{ id: ids.user, displayName: 'Catalog Cat' }],
    organizations: [{ id: ids.org, name: 'A', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: ids.org, userId: ids.user, roleKeys: ['owner'] }],
  }),
);
const inOrg = <T>(fn: (tx: Tx) => Promise<T>) => tenancy.forOrg({ userId: ids.user, orgId: ids.org, correlationId: randomUUID() }, (s) => fn(s.tx));

// A small catalog of its own, so this suite never depends on the sample's contents.
const sedan = (year: number, trim: string, sizes: ImportVehicle['sizes']): ImportVehicle => ({
  ref: `${year}-sedan-${trim.toLowerCase()}`, year, make: 'Unitco', model: 'Sedan', trim, boltPattern: '5x114.3', centerBoreMm: 60.1, lugThread: 'M12x1.5',
  wheelDiameterMin: 17, wheelDiameterMax: 19, wheelWidthMin: 7, wheelWidthMax: 9, offsetMinMm: 35, offsetMaxMm: 50, sizes,
});
const VEHICLES: ImportVehicle[] = [
  sedan(2023, 'SE', [{ position: 'both', size: '235/45R18', oe: true, loadIndex: 94, speedRating: 'V' }, { position: 'both', size: '235/40R19', oe: false, loadIndex: 92, speedRating: 'V' }]),
  sedan(2024, 'SE', [{ position: 'both', size: '235/45R18', oe: true, loadIndex: 94, speedRating: 'V' }]),
  { ...sedan(2024, 'GT', [{ position: 'front', size: '235/40R19', oe: true, loadIndex: 96, speedRating: 'Y' }, { position: 'rear', size: '255/35R19', oe: true, loadIndex: 96, speedRating: 'Y' }]), model: 'Coupe', ref: '2024-coupe-gt' },
];
const tire = (ref: string, size: string, loadIndex: number, listCents: number, brand = 'Tirely'): ImportTire => ({
  ref, brand, model: 'Touring', size, season: 'all_season', loadIndex, speedRating: 'V', utqg: '600 A A', runFlat: false, listCents, currency: 'USD', imageUrl: null,
});
const TIRES: ImportTire[] = [
  { ...tire('t1', 'P235/45ZR18', 98, 15999), imageUrl: 'https://img.example.test/t1.jpg' },
  { ...tire('t2', '235/45R18', 94, 12999, 'Roadmark'), imageUrl: 'http://insecure.example.test/t2.jpg' },
  tire('t3', '225/45R18', 91, 9999), // below the factory load index: never offered for 235/45R18 (and a different size anyway)
  tire('t4', '235/40R19', 96, 17999),
  tire('t5', '245/40R19', 98, 18999),
  tire('t6', '255/35R19', 96, 19999), // also the 19-inch package size: -1.1% against the factory diameter, closer than 245/40R19's +1.5%
];
const WHEELS: ImportWheel[] = [
  { ref: 'w18', brand: 'Rimco', model: 'One', finish: 'Black', diameterIn: 18, widthIn: 8, boltPatterns: ['5x114.3'], offsetMm: 40, centerBoreMm: 73.1, loadRatingKg: 690, listCents: 21999, currency: 'USD', imageUrl: null },
  { ref: 'w19', brand: 'Rimco', model: 'One', finish: 'Black', diameterIn: 19, widthIn: 8.5, boltPatterns: ['5x114.3', '5x120'], offsetMm: 45, centerBoreMm: 60.1, loadRatingKg: 690, listCents: 25999, currency: 'USD', imageUrl: null },
  { ref: 'w18-112', brand: 'Rimco', model: 'One', finish: 'Black', diameterIn: 18, widthIn: 8, boltPatterns: ['5x112'], offsetMm: 40, centerBoreMm: 66.6, loadRatingKg: 690, listCents: 21999, currency: 'USD', imageUrl: null },
];
async function* pages<T>(items: T[]) {
  yield items;
}
const source = (over: Partial<{ vehicles: ImportVehicle[]; tires: ImportTire[]; wheels: ImportWheel[] }> = {}): CatalogImportSource => ({
  code: 'unit_test',
  name: 'Unit test catalog',
  kind: 'sample',
  vehicles: () => pages(over.vehicles ?? VEHICLES),
  tires: () => pages(over.tires ?? TIRES),
  wheels: () => pages(over.wheels ?? WHEELS),
});
const vehicleId = async (ref: string) => (await owner.query<{ id: string }>("select id from catalog.vehicles where source = 'unit_test' and source_ref = $1", [ref])).rows[0]!.id;
const tireId = async (ref: string) => (await owner.query<{ id: string }>("select id from catalog.tire_products where source = 'unit_test' and source_ref = $1", [ref])).rows[0]!.id;

describe('the catalog sync', () => {
  it('imports a source as the system role, reading sizes into their parts', async () => {
    expect(await workers.sweep((tx) => catalogSyncDue(tx, 'unit_test', 24))).toBe(true);
    const r = await workers.sweep((tx) => syncCatalog(tx, source()));
    expect(r).toEqual({ vehicles: 3, tires: 6, wheels: 3, retired: 0 });
    const t = (await owner.query("select size, width_mm, aspect, rim_in, list_cents, active from catalog.tire_products where source = 'unit_test' and source_ref = 't1'")).rows[0];
    expect(t).toMatchObject({ size: '235/45R18', width_mm: 235, aspect: 45, rim_in: '18.0', list_cents: '15999', active: true });
    // A provider photo is kept only at an https address; anything else is dropped, never failing the sync.
    const photos = (await owner.query("select source_ref, image_url from catalog.tire_products where source = 'unit_test' and source_ref in ('t1', 't2') order by source_ref")).rows;
    expect(photos).toEqual([{ source_ref: 't1', image_url: 'https://img.example.test/t1.jpg' }, { source_ref: 't2', image_url: null }]);
    expect(await workers.sweep((tx) => catalogSyncDue(tx, 'unit_test', 24))).toBe(false);
  });

  it('is idempotent: the same source again changes no ids and switches nothing off', async () => {
    const before = await vehicleId('2023-sedan-se');
    expect(await workers.sweep((tx) => syncCatalog(tx, source()))).toEqual({ vehicles: 3, tires: 6, wheels: 3, retired: 0 });
    expect(await vehicleId('2023-sedan-se')).toBe(before);
    expect((await owner.query("select count(*)::int as n from catalog.vehicle_sizes s join catalog.vehicles v on v.id = s.vehicle_id where v.source = 'unit_test'")).rows[0]?.n).toBe(5);
  });

  it('switches off what the source stops sending, and back on when it returns', async () => {
    const gone = await tireId('t5');
    const r = await workers.sweep((tx) => syncCatalog(tx, source({ tires: TIRES.filter((t) => t.ref !== 't5') })));
    expect(r.retired).toBe(1);
    expect(await inOrg((tx) => catalogTire(tx, gone))).toBeNull();
    await workers.sweep((tx) => syncCatalog(tx, source()));
    expect(await inOrg((tx) => catalogTire(tx, gone))).toMatchObject({ id: gone, size: '245/40R19' });
  });

  it('refuses a source that sends no vehicles or no tires, and changes nothing', async () => {
    await expect(workers.sweep((tx) => syncCatalog(tx, source({ tires: [] })))).rejects.toThrow(/sent no tires/);
    expect((await owner.query("select count(*)::int as n from catalog.tire_products where source = 'unit_test' and active")).rows[0]?.n).toBe(6);
  });

  it('lets companies read the catalog but never write it', async () => {
    expect((await inOrg((tx) => tx.query("select count(*)::int as n from catalog.vehicles where source = 'unit_test'"))).rows[0]).toEqual({ n: 3 });
    for (const sql of [
      "insert into catalog.vehicles (source, source_ref, year, make, model, trim, bolt_pattern, center_bore_mm) values ('unit_test', 'x', 2024, 'X', 'X', 'X', '5x100', 57.1)",
      "update catalog.tire_products set list_cents = 1 where source = 'unit_test'",
      "update catalog.wheel_products set list_cents = 1 where source = 'unit_test'",
      "delete from catalog.vehicle_sizes",
      "insert into catalog.sources (code, name, kind) values ('evil', 'Evil', 'provider')",
    ]) {
      await expect(inOrg((tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
  });
});

describe('picking a vehicle and what fits it', () => {
  it('steps through years, makes, models and trims', async () => {
    const pick = (q: Parameters<typeof vehicleChoices>[2]) => inOrg((tx) => vehicleChoices(tx, 'unit_test', q));
    expect(await pick({})).toEqual({ level: 'year', options: [{ value: '2024', label: '2024' }, { value: '2023', label: '2023' }] });
    expect(await pick({ year: 2024 })).toEqual({ level: 'make', options: [{ value: 'Unitco', label: 'Unitco' }] });
    expect((await pick({ year: 2024, make: 'Unitco' })).options.map((o) => o.value)).toEqual(['Coupe', 'Sedan']);
    const trims = await pick({ year: 2023, make: 'Unitco', model: 'Sedan' });
    expect(trims).toEqual({ level: 'trim', options: [{ value: 'SE', label: 'SE', vehicleId: await vehicleId('2023-sedan-se') }] });
  });

  it('matches tires by size and load, and wheels and packages by hub, size and diameter', async () => {
    const m = await inOrg(async (tx) => vehicleMatches(tx, (await catalogVehicle(tx, await vehicleId('2023-sedan-se')))!, { wheels: true }));
    expect(m.sizes.map((s) => [s.size, s.oe, s.tires.map((t) => t.brand + ':' + t.size).sort()])).toEqual([
      ['235/45R18', true, ['Roadmark:235/45R18', 'Tirely:235/45R18']],
      ['235/40R19', false, ['Tirely:235/40R19']],
    ]);
    expect(m.wheels.map((w) => [w.wheel.diameterIn, w.hubRings])).toEqual([[18, true], [19, false]]);
    expect(m.packages.map((p) => [p.wheel.diameterIn, p.size, p.tires.length])).toEqual([[18, '235/45R18', 2], [19, '255/35R19', 1]]);
  });

  it('sells tires by axle on a staggered vehicle and offers no wheels', async () => {
    const m = await inOrg(async (tx) => vehicleMatches(tx, (await catalogVehicle(tx, await vehicleId('2024-coupe-gt')))!, { wheels: true }));
    expect(m.sizes.map((s) => [s.position, s.size, s.tires.length])).toEqual([['front', '235/40R19', 1], ['rear', '255/35R19', 1]]);
    expect([m.wheels.length, m.packages.length]).toEqual([0, 0]);
  });

  it('leaves wheels out unless asked', async () => {
    const m = await inOrg(async (tx) => vehicleMatches(tx, (await catalogVehicle(tx, await vehicleId('2024-sedan-se')))!, { wheels: false }));
    expect([m.sizes.length, m.wheels.length, m.packages.length]).toEqual([1, 0, 0]);
  });
});
