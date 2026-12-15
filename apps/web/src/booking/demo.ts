import type { PricedOffer } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';
import { DEMO_TIRES } from './demo-catalog';

/*
 * The booking site's demo: a pretend tire company in Tampa, so the site can be tried with no server.
 * It follows the API's shapes and its main rules: prices are re-checked, a held time is gone for others,
 * the hold runs out, addresses outside the area are refused, and the card form is a test one.
 */

type Input = { params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> };
type Price = PricedOffer;

const fail = (status: number, code: string, title: string) => new LugsyApiError(status, { type: 'about:blank', status, code, title } as never);
const uid = (n: number) => `0190f3c4-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** The offers for "I know my tire size": real tire lines at their 17-inch list price, scaled for other sizes. */
const TIRES = [
  { brand: 'Michelin', model: 'Defender2', season: 'all_season', unitPriceCents: 20999 },
  { brand: 'Continental', model: 'TrueContact Tour 54', season: 'all_season', unitPriceCents: 17999 },
  { brand: 'Goodyear', model: 'Assurance WeatherReady2', season: 'all_weather', unitPriceCents: 21999 },
  { brand: 'General', model: 'AltiMAX RT45', season: 'all_season', unitPriceCents: 17200 },
] as const;
/** A few catalog vehicles for the demo's vehicle search: year, make, model, trim and their tire sizes. */
const VEHICLES = [
  { make: 'Toyota', model: 'RAV4', trims: { LE: ['225/65R17'], XLE: ['225/65R17', '225/60R18'], Limited: ['235/55R19'] } },
  { make: 'Toyota', model: 'Camry', trims: { LE: ['205/65R16', '215/55R17'], SE: ['235/45R18', '235/40R19'] } },
  { make: 'Honda', model: 'CR-V', trims: { EX: ['235/60R18'], 'Sport Touring': ['235/55R19'] } },
  { make: 'Ford', model: 'F-150', trims: { XLT: ['265/70R17', '275/65R18'], Lariat: ['275/60R20'] } },
  { make: 'Ford', model: 'Mustang', trims: { 'GT Performance Pack': ['F:255/40R19', 'R:275/40R19'] } },
] as const;
const YEARS = [2024, 2023, 2022, 2021];
const vehicleIdOf = (year: number, make: string, model: string, trim: string) =>
  uid(5000 + year * 10 + VEHICLES.findIndex((v) => v.make === make && v.model === model) * 1000 + Object.keys(VEHICLES.find((v) => v.make === make && v.model === model)!.trims).indexOf(trim));
function vehicleById(id: string) {
  for (const year of YEARS) for (const v of VEHICLES) for (const trim of Object.keys(v.trims)) if (vehicleIdOf(year, v.make, v.model, trim) === id) return { year, make: v.make, model: v.model, trim, sizes: (v.trims as Record<string, readonly string[]>)[trim]! };
  return null;
}
/** Sample list price for a size: wider and bigger wheels cost more. */
const sizeFactor = (size: string) => {
  const m = /(\d{3})\/\d{2}R(\d{2})$/.exec(size);
  return m ? 1 + 0.09 * (Number(m[2]) - 17) + Math.max(0, Number(m[1]) - 225) * 0.002 : 1;
};
/** An offer line priced for a size. */
const atSize = (t: (typeof TIRES)[number], size: string) => ({ ...t, unitPriceCents: Math.round((t.unitPriceCents * sizeFactor(size)) / 100) * 100 - 1 });
const TIME_ZONE = 'America/New_York';
const HOLD_MS = 10 * 60_000;

export function createBookingDemo(nowMs: () => number = () => Date.now()): LugsyClient {
  const held = new Map<string, string>(); // window start -> booking id
  const bookings = new Map<string, { id: string; status: 'awaiting_card' | 'confirmed' | 'expired' | 'failed'; window: { start: string; end: string }; totalCents: number; expiresAt: string; confirmedAt: string | null; card: boolean; secret: string }>();
  let seq = 100;

  const price = (o: { brand: string; model: string; season: Price['season']; unitPriceCents: number }, i: number, size: string, count: number): Price => {
    const lines = [
      { kind: 'tire' as const, code: 'tire', description: `${o.brand} ${o.model} ${size}`, quantity: count, unitCents: o.unitPriceCents, totalCents: o.unitPriceCents * count },
      { kind: 'service' as const, code: 'install', description: 'Mount and balance', quantity: count, unitCents: 3000, totalCents: 3000 * count },
      { kind: 'service' as const, code: 'valve', description: 'New valve stems', quantity: count, unitCents: 500, totalCents: 500 * count },
      { kind: 'fee' as const, code: 'disposal', description: 'Old tire disposal', quantity: count, unitCents: 600, totalCents: 600 * count },
      { kind: 'fee' as const, code: 'mobile', description: 'Mobile service', quantity: 1, unitCents: 2900, totalCents: 2900 },
    ];
    const subtotalCents = lines.reduce((s, l) => s + l.totalCents, 0);
    const taxCents = Math.round(subtotalCents * 0.07);
    return {
      offerId: uid(10 + i),
      brand: o.brand,
      model: o.model,
      size,
      season: o.season,
      unitPriceCents: o.unitPriceCents,
      lines: [...lines, { kind: 'tax', code: 'tax', description: 'Sales tax (7%)', quantity: 1, unitCents: taxCents, totalCents: taxCents }],
      subtotalCents,
      taxCents,
      totalCents: subtotalCents + taxCents,
    };
  };

  /** Two-hour windows, 8 am to 4 pm New York time, for the next week; some are already booked. */
  const windows = () => {
    const out: Array<{ start: string; end: string }> = [];
    const lead = nowMs() + 3 * 3_600_000;
    for (let d = 0; d < 8; d += 1) {
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(nowMs() + d * 86_400_000));
      if (new Date(`${day}T12:00:00Z`).getUTCDay() === 0) continue; // closed Sundays
      for (const hour of [8, 10, 12, 14]) {
        const start = zoned(day, hour);
        const busy = (d * 7 + hour) % 5 === 0; // a made-up pattern of times already taken
        if (Date.parse(start) < lead || busy || held.has(start)) continue;
        out.push({ start, end: new Date(Date.parse(start) + 2 * 3_600_000).toISOString() });
      }
    }
    return out;
  };

  const expire = () => {
    for (const b of bookings.values()) {
      if (b.status === 'awaiting_card' && Date.parse(b.expiresAt) <= nowMs()) {
        b.status = 'expired';
        held.delete(b.window.start);
      }
    }
  };
  const view = (b: NonNullable<ReturnType<typeof bookings.get>>) => ({
    id: b.id, status: b.status, failureCode: b.status === 'expired' ? 'expired' : null, window: b.window, totalCents: b.totalCents, currency: 'USD', expiresAt: b.expiresAt, confirmedAt: b.confirmedAt,
  });
  const find = (i: Input) => {
    expire();
    const b = bookings.get(String(i.params?.bookingId));
    if (!b) throw fail(404, 'booking.not_found', 'Booking not found');
    return b;
  };

  const handlers: Record<string, (i: Input) => unknown> = {
    getBookingSite: () => ({ slug: 'demo', name: 'Bay Mobile Tire', currency: 'USD', timeZone: TIME_ZONE, accepting: true, windowMinutes: 120, horizonDays: 7, website: true, vehicleSearch: true, wheels: false, catalogSample: true }),
    listBookingVehicles: (i) => {
      const year = i.query?.year === undefined ? null : Number(i.query.year);
      const make = i.query?.make as string | undefined;
      const model = i.query?.model as string | undefined;
      const opt = (v: string) => ({ value: v, label: v });
      if (year === null) return { level: 'year', options: YEARS.map((y) => opt(String(y))) };
      if (!make) return { level: 'make', options: [...new Set(VEHICLES.map((v) => v.make))].sort().map(opt) };
      if (!model) return { level: 'model', options: VEHICLES.filter((v) => v.make === make).map((v) => opt(v.model)).sort((a, b) => a.value.localeCompare(b.value)) };
      const v = VEHICLES.find((x) => x.make === make && x.model === model);
      if (!v) throw fail(404, 'booking.vehicle_not_found', 'That vehicle is not in the catalog');
      return { level: 'trim', options: Object.keys(v.trims).sort().map((t) => ({ ...opt(t), vehicleId: vehicleIdOf(year, make, model, t) })) };
    },
    getBookingVehicleCatalog: (i) => {
      const v = vehicleById(String(i.params?.vehicleId));
      if (!v) throw fail(404, 'booking.vehicle_not_found', 'That vehicle is not in the catalog');
      const count = Number(i.query?.count ?? 4);
      const staggered = v.sizes.some((s) => s.includes(':'));
      return {
        vehicle: { id: String(i.params?.vehicleId), year: v.year, make: v.make, model: v.model, trim: v.trim, boltPattern: '5x114.3', staggered },
        count,
        currency: 'USD',
        sample: true,
        sizes: v.sizes.map((raw, n) => {
          const [position, size] = raw.includes(':') ? [raw.startsWith('F') ? 'front' : 'rear', raw.slice(2)] : ['both', raw];
          const tires = DEMO_TIRES.flatMap(([brand, model, tireSize, season, loadIndex, speedRating, utqg, listCents], k) => {
            if (tireSize !== size) return [];
            const p = price({ brand, model, season, unitPriceCents: listCents }, k, size, count);
            return [{
              productId: uid(2000 + k), brand, model, size, season, loadIndex, speedRating, utqg,
              imageUrl: null, featured: brand === 'Goodyear', unitPriceCents: p.unitPriceCents, lines: p.lines, subtotalCents: p.subtotalCents, taxCents: p.taxCents, totalCents: p.totalCents,
            }];
          });
          tires.sort((a, b) => Number(b.featured) - Number(a.featured) || a.totalCents - b.totalCents);
          return { position, size, oe: n === 0 || staggered, tires: tires.slice(0, 12) };
        }),
        wheels: [],
        packages: [],
      };
    },
    listBookingOffers: (i) => {
      const size = String(i.query?.size);
      const count = Number(i.query?.count ?? 4);
      return { size, count, currency: 'USD', items: TIRES.map((t, n) => price(atSize(t, size), n, size, count)) };
    },
    listBookingWindows: () => ({ timeZone: TIME_ZONE, windows: windows() }),
    geocodeBookingAddress: (i) => {
      const zip = String(i.query?.postalCode ?? '');
      if (!String(i.query?.line1 ?? '').trim()) throw fail(422, 'address.not_found', 'We could not find that address');
      // The demo company works around Tampa Bay: ZIP codes 335xx and 336xx.
      const n = [...String(i.query?.line1)].reduce((s, c) => s + c.charCodeAt(0), 0);
      return { lat: 27.95 + (n % 50) / 1000, lng: -82.46 + (n % 70) / 1000, precision: 'street', inServiceArea: /^33[56]\d\d$/.test(zip) };
    },
    createOnlineBooking: (i) => {
      expire();
      const body = i.body as { offerId?: string; catalogTire?: { productId: string; vehicleId: string }; tireCount: number; vehicle: { tireSize: string }; window: { start: string; end: string }; quotedTotalCents: number; location: { address: { postalCode: string } } };
      let total: number;
      if (body.catalogTire) {
        const c = handlers.getBookingVehicleCatalog!({ params: { vehicleId: body.catalogTire.vehicleId }, query: { count: body.tireCount } }) as { sizes: Array<{ tires: Array<{ productId: string; totalCents: number }> }> };
        const t = c.sizes.flatMap((s) => s.tires).find((x) => x.productId === body.catalogTire!.productId);
        if (!t) throw fail(422, 'booking.offer_not_found', 'That tire is no longer offered');
        total = t.totalCents;
      } else {
        const offerIndex = TIRES.findIndex((_, n) => uid(10 + n) === body.offerId);
        if (offerIndex < 0) throw fail(422, 'booking.offer_not_found', 'That tire is no longer offered');
        total = price(atSize(TIRES[offerIndex]!, body.vehicle.tireSize), offerIndex, body.vehicle.tireSize, body.tireCount).totalCents;
      }
      if (total !== body.quotedTotalCents) throw fail(409, 'booking.price_changed', 'Prices changed');
      if (!/^33[56]\d\d$/.test(body.location.address.postalCode)) throw fail(422, 'booking.out_of_area', 'That address is outside the service area');
      if (held.has(body.window.start) || !windows().some((w) => w.start === body.window.start)) throw fail(409, 'booking.window_unavailable', 'That time is taken');
      const id = uid((seq += 1));
      const secret = `test_seti_demo${seq}_secret_test`;
      bookings.set(id, { id, status: 'awaiting_card', window: body.window, totalCents: total, expiresAt: new Date(nowMs() + HOLD_MS).toISOString(), confirmedAt: null, card: false, secret });
      held.set(body.window.start, id);
      return { ...view(bookings.get(id)!), cardSetup: { provider: 'test', clientSecret: secret, publicKey: null, account: null } };
    },
    completeTestCard: (i) => {
      const b = find(i);
      if (b.secret !== i.body?.clientSecret) throw fail(404, 'booking.not_found', 'Booking not found');
      if (b.status !== 'awaiting_card') throw fail(409, 'booking.card_incomplete', 'That card form has expired');
      b.card = true;
      return { saved: true };
    },
    confirmOnlineBooking: (i) => {
      const b = find(i);
      if (b.status !== 'awaiting_card') return view(b);
      if (!b.card) throw fail(409, 'booking.card_incomplete', 'The card has not been saved yet');
      b.status = 'confirmed';
      b.confirmedAt = new Date(nowMs()).toISOString();
      return view(b);
    },
    getOnlineBooking: (i) => view(find(i)),
  };

  const client: LugsyClient = {
    withOrg: () => client,
    call: (async (operation: string, input: Input) => {
      await new Promise((r) => setTimeout(r, 250));
      const h = handlers[operation];
      if (!h) throw fail(501, 'demo.not_available', 'Not available in the demo');
      return structuredClone(h(input ?? {}));
    }) as LugsyClient['call'],
  };
  return client;
}

/** The UTC instant of hour:00 on a New York calendar day. */
function zoned(day: string, hour: number): string {
  const guess = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hour: 'numeric', hourCycle: 'h23' }).format(new Date(guess));
  const offset = Number(parts) - hour; // New York is behind UTC, so this is negative
  return new Date(guess - offset * 3_600_000).toISOString();
}
