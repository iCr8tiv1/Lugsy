/**
 * The vehicle catalog on a booking page, end to end against real Postgres (ADR 0035): the sample catalog
 * synced the way the workers sync it, the switches that turn it on, what fits a vehicle priced by the
 * company's catalog rules, and a catalog tire booked into a job.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BookingSite, BookingVehicleCatalog, BookingVehicles, CreatedOnlineBooking, OnlineBooking, ProblemDetails, RuleSetVersion } from '@lugsy/contracts';
import { syncCatalog } from '@lugsy/catalog';
import { createPgTenancy, createPgWorkerDb } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { localDay, windowGrid } from '@lugsy/dispatch';
import { SAMPLE_TIRES, sampleCatalog } from '@lugsy/fitment-data-adapter';
import { catalogUnitPrice } from '@lugsy/quote-engine';
import { fixture, headers, ids, makeTestApp } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());

const { app, payments, clock } = makeTestApp({ tenancy: createPgTenancy(owner, { allowPrivilegedLogin: true }), limits: { ipPerMinute: 10_000, userPerMinute: 10_000, bookingsPerMinute: 10_000 } });
const send = (method: string, path: string, orgId: string, body?: unknown, key?: string) =>
  app.request(path, { method, headers: headers('owner', orgId, key ? { 'idempotency-key': key } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const pub = (method: string, path: string, body?: unknown, key?: string) =>
  app.request(path, { method, headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const codeOf = async (res: Response) => ProblemDetails.parse(await res.json()).code;
const flagOn = (key: string, org: string) => owner.query('update core.feature_flags set allow_orgs = array_append(allow_orgs, $2::uuid) where key = $1', [key, org]);

const org = '0190a000-0000-7000-8000-0000000000c7';
const slug = 'catalog-tires';
const base = `/v1/public/booking/${slug}`;
const zone = 'America/New_York';
const baseRules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: [] } };
const catalogRules = { tireMarkupBp: 1500, wheelMarkupBp: 2000, rounding: 'ninety_nine', wheelInstallCentsPerWheel: 1500, featuredBrands: ['Goodyear'] };
let n = 0;
const publish = async (rules: Record<string, unknown>) => {
  n += 1;
  const draft = RuleSetVersion.parse(await (await send('POST', '/v1/service-studio/rule-sets', org, { rules }, `cat-rules-${n}a`)).json());
  expect((await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, org, { version: draft.version }, `cat-rules-${n}b`)).status).toBe(200);
};
let grid: Array<{ start: number; end: number }> = [];
const win = (i: number) => ({ start: new Date(grid[i]?.start ?? 0).toISOString(), end: new Date(grid[i]?.end ?? 0).toISOString() });

beforeAll(async () => {
  // The fixture's users (idempotent); its companies belong to another suite.
  await seedFixture(owner, {
    users: fixture.users,
    organizations: [{ id: org, name: 'Catalog Tire Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: ids.owner, roleKeys: ['owner'] }, { orgId: org, userId: ids.tech, roleKeys: ['technician'] }],
  });
  // The sample catalog, synced as the workers sync it.
  await createPgWorkerDb(owner, { allowPrivilegedLogin: true }).sweep((tx) => syncCatalog(tx, sampleCatalog));
  await publish(baseRules);
  expect((await send('PUT', '/v1/payments/account', org, { accountRef: 'acct_test_enabled' }, 'cat-acct-01')).status).toBe(200);
  const page = { slug, enabled: true, windowMinutes: 120, leadMinutes: 240, horizonDays: 30, jobsPerWindow: 1, holdMinutes: 15 };
  expect((await send('PUT', '/v1/booking-page', org, page, 'cat-page-01')).status).toBe(200);
  grid = windowGrid(localDay(Date.now() + 20 * 86_400_000, zone), 1, 120, zone).slice(4, 8);
  expect((await send('POST', '/v1/shifts', org, { userId: ids.tech, start: win(0).start, end: win(3).end }, 'cat-shift-01')).status).toBe(201);
  await flagOn('booking_site', org);
});

const rav4 = async () => {
  const trims = BookingVehicles.parse(await (await pub('GET', `${base}/vehicles?year=2021&make=Toyota&model=RAV4`)).json());
  return trims.options.find((o) => o.value === 'LE')?.vehicleId ?? '';
};

describe('switching the vehicle catalog on', () => {
  it('stays off until the flag is on and catalog prices are published', async () => {
    const site = async () => BookingSite.parse(await (await pub('GET', base)).json());
    expect(await site()).toMatchObject({ vehicleSearch: false, wheels: false, catalogSample: false });
    expect(await codeOf(await pub('GET', `${base}/vehicles`))).toBe('booking.catalog_off');
    await flagOn('catalog_vehicle_search', org);
    expect((await site()).vehicleSearch).toBe(false); // no catalog prices in the published list yet
    await publish({ ...baseRules, catalog: catalogRules });
    expect(await site()).toMatchObject({ vehicleSearch: true, wheels: false, catalogSample: true });
  });

  it('steps through years, makes, models and trims of the catalog', async () => {
    const years = BookingVehicles.parse(await (await pub('GET', `${base}/vehicles`)).json());
    expect(years.level).toBe('year');
    expect(years.options.map((o) => o.value)).toContain('2021');
    const makes = BookingVehicles.parse(await (await pub('GET', `${base}/vehicles?year=2021`)).json());
    expect(makes.options.map((o) => o.value)).toEqual(expect.arrayContaining(['Ford', 'Toyota', 'Tesla']));
    const trims = BookingVehicles.parse(await (await pub('GET', `${base}/vehicles?year=2021&make=Toyota&model=RAV4`)).json());
    expect(trims).toMatchObject({ level: 'trim' });
    expect(trims.options.map((o) => o.value)).toEqual(['LE', 'Limited', 'XLE', 'XLE Premium']);
    expect(trims.options.every((o) => o.vehicleId)).toBe(true);
  });
});

describe('what fits a vehicle', () => {
  it('lists tires in the factory size, featured brand first, each priced in full by the catalog rules', async () => {
    const c = BookingVehicleCatalog.parse(await (await pub('GET', `${base}/vehicles/${await rav4()}/catalog?count=4`)).json());
    expect(c).toMatchObject({ vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', trim: 'LE', boltPattern: '5x114.3', staggered: false }, count: 4, sample: true, wheels: [], packages: [] });
    const [size] = c.sizes;
    expect(size).toMatchObject({ position: 'both', size: '225/65R17', oe: true });
    expect(size!.tires[0]).toMatchObject({ brand: 'Goodyear', featured: true });
    for (const t of size!.tires) {
      const list = SAMPLE_TIRES.find((s) => s.brand === t.brand && s.model === t.model && s.size === t.size)!.listCents;
      expect(t.unitPriceCents).toBe(catalogUnitPrice(list, 1500, 'ninety_nine'));
      expect(t.lines.find((l) => l.kind === 'tire')).toMatchObject({ quantity: 4, unitCents: t.unitPriceCents, description: `${t.brand} ${t.model} 225/65R17` });
      expect(t.totalCents).toBe(t.lines.reduce((s, l) => s + l.totalCents, 0));
    }
    // After the featured brand, cheapest first.
    const rest = size!.tires.filter((t) => !t.featured).map((t) => t.totalCents);
    expect(rest).toEqual([...rest].sort((a, b) => a - b));
  });

  it('adds wheels and packages when the company sells wheels', async () => {
    await flagOn('catalog_wheels', org);
    expect(BookingSite.parse(await (await pub('GET', base)).json()).wheels).toBe(true);
    const c = BookingVehicleCatalog.parse(await (await pub('GET', `${base}/vehicles/${await rav4()}/catalog?count=4`)).json());
    expect(c.wheels.length).toBeGreaterThan(0);
    const w = c.wheels[0]!;
    expect(w.lines.map((l) => l.code)).toEqual(['wheel', 'install', 'valve', 'wheel_install', 'mobile', 'sales_tax']);
    expect(w.hubRings).toBe(true); // every sample car wheel is bored wider than the RAV4's 60.1 mm hub
    expect(c.packages.length).toBeGreaterThan(0);
    for (const p of c.packages) {
      expect(Math.abs(p.diameterChangePercent)).toBeLessThanOrEqual(3);
      expect(p.tire.size).toMatch(new RegExp(`R${p.wheel.diameterIn}$`));
      expect(p.lines.map((l) => l.code)).toEqual(['tire', 'wheel', 'install', 'valve', 'wheel_install', 'mobile', 'sales_tax']);
    }
  });

  it('sells a staggered car its tires by axle and no wheels', async () => {
    const trims = BookingVehicles.parse(await (await pub('GET', `${base}/vehicles?year=2020&make=Ford&model=Mustang`)).json());
    const gt = trims.options.find((o) => o.value === 'GT Performance Pack')!.vehicleId!;
    const c = BookingVehicleCatalog.parse(await (await pub('GET', `${base}/vehicles/${gt}/catalog`)).json());
    expect(c.vehicle.staggered).toBe(true);
    expect(c.sizes.map((s) => [s.position, s.size])).toEqual([['front', '255/40R19'], ['rear', '275/40R19']]);
    expect([c.wheels.length, c.packages.length]).toEqual([0, 0]);
  });

  it('refuses an unknown vehicle', async () => {
    expect(await codeOf(await pub('GET', `${base}/vehicles/0190a000-0000-7000-8000-00000000dead/catalog`))).toBe('booking.vehicle_not_found');
  });
});

describe('booking a catalog tire', () => {
  const contact = { name: 'Casey Catalog', phone: '+16175550177' };
  const location = { address: { line1: '1 Main St', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.36, lng: -71.06 };
  const pick = async () => {
    const vehicleId = await rav4();
    const c = BookingVehicleCatalog.parse(await (await pub('GET', `${base}/vehicles/${vehicleId}/catalog?count=4`)).json());
    return { vehicleId, tire: c.sizes[0]!.tires[0]! };
  };
  const body = (vehicleId: string, productId: string, total: number, i: number, extra: Record<string, unknown> = {}) => ({
    catalogTire: { productId, vehicleId },
    tireCount: 4,
    vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', trim: 'LE', tireSize: '225/65R17' },
    location,
    window: win(i),
    contact: { ...contact, phone: `+1617555017${i}` },
    quotedTotalCents: total,
    ...extra,
  });
  const setupRef = async (bookingId: string) =>
    (await owner.query<{ setup_ref: string }>('select s.setup_ref from money.card_setups s join booking.online_bookings b on b.card_setup_id = s.id where b.id = $1', [bookingId])).rows[0]?.setup_ref ?? '';

  it('refuses a tire that does not fit, and a booking naming both an offer and a catalog tire', async () => {
    const { vehicleId, tire } = await pick();
    const f150 = BookingVehicles.parse(await (await pub('GET', `${base}/vehicles?year=2021&make=Ford&model=F-150`)).json()).options[0]!.vehicleId!;
    expect(await codeOf(await pub('POST', `${base}/bookings`, body(f150, tire.productId, tire.totalCents, 0, { vehicle: { year: 2021, make: 'Ford', model: 'F-150', tireSize: '225/65R17' } }), 'cat-book-01'))).toBe('booking.size_mismatch');
    expect(await codeOf(await pub('POST', `${base}/bookings`, body(vehicleId, tire.productId, tire.totalCents, 0, { vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', tireSize: '235/55R19' } }), 'cat-book-02'))).toBe('booking.size_mismatch');
    expect(await codeOf(await pub('POST', `${base}/bookings`, body(vehicleId, tire.productId, tire.totalCents, 0, { offerId: tire.productId }), 'cat-book-03'))).toBe('request.invalid');
    expect(await codeOf(await pub('POST', `${base}/bookings`, body(vehicleId, tire.productId, tire.totalCents - 1, 0), 'cat-book-04'))).toBe('booking.price_changed');
  });

  it('books it into a job whose tire line names the catalog tire, and keeps the vehicle’s catalog reference', async () => {
    const { vehicleId, tire } = await pick();
    const created = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, body(vehicleId, tire.productId, tire.totalCents, 0), 'cat-book-10')).json());
    expect(created).toMatchObject({ status: 'awaiting_card', totalCents: tire.totalCents });
    payments.completeSetup(await setupRef(created.id), 'succeeded', clock.now);
    expect(OnlineBooking.parse(await (await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'cat-conf-10')).json()).status).toBe('confirmed');

    const { job_id: jobId } = (await owner.query<{ job_id: string }>('select job_id from booking.online_bookings where id = $1', [created.id])).rows[0]!;
    const line = (await owner.query("select tire_product_id, description, quantity, unit_cents from jobs.job_lines where job_id = $1 and kind = 'tire'", [jobId])).rows[0];
    expect(line).toMatchObject({ tire_product_id: tire.productId, description: `${tire.brand} ${tire.model} 225/65R17`, unit_cents: String(tire.unitPriceCents) });
    const v = (await owner.query('select v.trim, v.fitment_provider, v.fitment_id from booking.vehicles v join jobs.jobs j on j.vehicle_id = v.id where j.id = $1', [jobId])).rows[0];
    expect(v).toEqual({ trim: 'LE', fitment_provider: 'sample', fitment_id: '2021-toyota-rav4-le' });
  });

  it('fails a booking whose catalog price changed before it was confirmed', async () => {
    const { vehicleId, tire } = await pick();
    const created = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, body(vehicleId, tire.productId, tire.totalCents, 1), 'cat-book-20')).json());
    await publish({ ...baseRules, catalog: { ...catalogRules, tireMarkupBp: 2500 } });
    payments.completeSetup(await setupRef(created.id), 'succeeded', clock.now);
    expect(OnlineBooking.parse(await (await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'cat-conf-20')).json())).toMatchObject({ status: 'failed', failureCode: 'price_changed' });
  });
});
