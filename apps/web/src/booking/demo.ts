import type { PricedOffer } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';

/*
 * The booking site's demo: a pretend tire company in Tampa, so the site can be tried with no server.
 * It follows the API's shapes and its main rules: prices are re-checked, a held time is gone for others,
 * the hold runs out, addresses outside the area are refused, and the card form is a test one.
 */

type Input = { params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> };
type Price = PricedOffer;

const fail = (status: number, code: string, title: string) => new LugsyApiError(status, { type: 'about:blank', status, code, title } as never);
const uid = (n: number) => `0190f3c4-0000-7000-8000-${String(n).padStart(12, '0')}`;

const TIRES = [
  { brand: 'Michelin', model: 'Defender2', season: 'all_season', unitPriceCents: 18900 },
  { brand: 'Continental', model: 'TrueContact Tour', season: 'all_season', unitPriceCents: 16400 },
  { brand: 'Goodyear', model: 'Assurance WeatherReady', season: 'all_weather', unitPriceCents: 17200 },
  { brand: 'General', model: 'AltiMAX RT45', season: 'all_season', unitPriceCents: 11900 },
] as const;
const TIME_ZONE = 'America/New_York';
const HOLD_MS = 10 * 60_000;

export function createBookingDemo(nowMs: () => number = () => Date.now()): LugsyClient {
  const held = new Map<string, string>(); // window start -> booking id
  const bookings = new Map<string, { id: string; status: 'awaiting_card' | 'confirmed' | 'expired' | 'failed'; window: { start: string; end: string }; totalCents: number; expiresAt: string; confirmedAt: string | null; card: boolean; secret: string }>();
  let seq = 100;

  const price = (o: (typeof TIRES)[number], i: number, size: string, count: number): Price => {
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
    getBookingSite: () => ({ slug: 'demo', name: 'Bay Mobile Tire', currency: 'USD', timeZone: TIME_ZONE, accepting: true, windowMinutes: 120, horizonDays: 7, website: true }),
    listBookingOffers: (i) => {
      const size = String(i.query?.size);
      const count = Number(i.query?.count ?? 4);
      return { size, count, currency: 'USD', items: TIRES.map((t, n) => price(t, n, size, count)) };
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
      const body = i.body as { offerId: string; tireCount: number; vehicle: { tireSize: string }; window: { start: string; end: string }; quotedTotalCents: number; location: { address: { postalCode: string } } };
      const offerIndex = TIRES.findIndex((_, n) => uid(10 + n) === body.offerId);
      if (offerIndex < 0) throw fail(422, 'booking.offer_not_found', 'That tire is no longer offered');
      const total = price(TIRES[offerIndex]!, offerIndex, body.vehicle.tireSize, body.tireCount).totalCents;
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
