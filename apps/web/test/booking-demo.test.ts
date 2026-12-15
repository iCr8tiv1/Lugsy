import { describe, expect, it } from 'vitest';
import { endpoints, type OperationId } from '@lugsy/contracts';
import { createBookingDemo } from '../src/booking/demo';

/* The booking demo stands in for the public booking API: its answers must parse with the API's schemas. */

describe('the booking demo', () => {
  let now = Date.parse('2026-03-05T14:00:00Z');
  const client = createBookingDemo(() => now);
  const call = async (op: OperationId, input: object = {}) => {
    const value = await (client.call as (o: string, i: object) => Promise<unknown>)(op, input);
    const r = endpoints[op].response.body.safeParse(value);
    if (!r.success) throw new Error(`${op}: ${r.error.message}`);
    return r.data as never;
  };
  const params = { slug: 'demo' };

  it('walks a booking through in the API’s shapes and rules', async () => {
    await call('getBookingSite', { params });
    const offers: { items: Array<{ offerId: string; totalCents: number }> } = await call('listBookingOffers', { params, query: { size: '225/65R17', count: 4 } });
    const windows: { windows: Array<{ start: string; end: string }> } = await call('listBookingWindows', { params, query: {} });
    const where: { lat: number; lng: number; inServiceArea: boolean } = await call('geocodeBookingAddress', { params, query: { line1: '1 Main St', city: 'Tampa', region: 'FL', postalCode: '33611' } });
    expect(where.inServiceArea).toBe(true);
    const offer = offers.items[0]!;
    const window = windows.windows[0]!;
    const body = (extra: object = {}) => ({
      offerId: offer.offerId, tireCount: 4, vehicle: { make: 'Toyota', model: 'RAV4', tireSize: '225/65R17' },
      location: { address: { line1: '1 Main St', city: 'Tampa', region: 'FL', postalCode: '33611', country: 'US' }, lat: where.lat, lng: where.lng },
      window, contact: { name: 'Maria', phone: '+18135550142', textUpdates: false }, marketingOk: false, quotedTotalCents: offer.totalCents, ...extra,
    });

    await expect(call('createOnlineBooking', { params, body: body({ quotedTotalCents: 1 }) })).rejects.toMatchObject({ code: 'booking.price_changed' });
    const created: { id: string; cardSetup: { clientSecret: string } } = await call('createOnlineBooking', { params, body: body() });
    await expect(call('createOnlineBooking', { params, body: body() })).rejects.toMatchObject({ code: 'booking.window_unavailable' });
    await expect(call('confirmOnlineBooking', { params: { ...params, bookingId: created.id } })).rejects.toMatchObject({ code: 'booking.card_incomplete' });
    await expect(call('completeTestCard', { params: { ...params, bookingId: created.id }, body: { clientSecret: 'test_seti_other_secret_test' } })).rejects.toMatchObject({ code: 'booking.not_found' });
    await call('completeTestCard', { params: { ...params, bookingId: created.id }, body: { clientSecret: created.cardSetup.clientSecret } });
    const done: { status: string } = await call('confirmOnlineBooking', { params: { ...params, bookingId: created.id } });
    expect(done.status).toBe('confirmed');
  });

  it('lets a hold run out and frees the time', async () => {
    const offers: { items: Array<{ offerId: string; totalCents: number }> } = await call('listBookingOffers', { params, query: { size: '225/65R17', count: 2 } });
    const windows: { windows: Array<{ start: string; end: string }> } = await call('listBookingWindows', { params, query: {} });
    const w = windows.windows[1]!;
    const created: { id: string } = await call('createOnlineBooking', {
      params,
      body: { offerId: offers.items[0]!.offerId, tireCount: 2, vehicle: { make: 'Ford', model: 'F-150', tireSize: '225/65R17' }, location: { address: { line1: '2 Bay St', city: 'Tampa', region: 'FL', postalCode: '33602', country: 'US' }, lat: 27.95, lng: -82.46 }, window: w, contact: { name: 'Ben', phone: '+18135550143', textUpdates: true }, marketingOk: false, quotedTotalCents: offers.items[0]!.totalCents },
    });
    now += 11 * 60_000;
    const status: { status: string; failureCode: string | null } = await call('getOnlineBooking', { params: { ...params, bookingId: created.id } });
    expect(status).toMatchObject({ status: 'expired', failureCode: 'expired' });
    const again: { windows: Array<{ start: string }> } = await call('listBookingWindows', { params, query: {} });
    expect(again.windows.some((x) => x.start === w.start)).toBe(true);
  });
  it('looks tires up by vehicle in the API’s shapes, and books a catalog tire', async () => {
    const site: { vehicleSearch: boolean; catalogSample: boolean } = await call('getBookingSite', { params });
    expect(site).toMatchObject({ vehicleSearch: true, catalogSample: true });
    const years: { level: string; options: Array<{ value: string }> } = await call('listBookingVehicles', { params, query: {} });
    expect(years.level).toBe('year');
    const trims: { options: Array<{ value: string; vehicleId?: string }> } = await call('listBookingVehicles', { params, query: { year: 2022, make: 'Toyota', model: 'RAV4' } });
    const vehicleId = trims.options.find((o) => o.value === 'XLE')!.vehicleId!;
    const catalog: { sizes: Array<{ size: string; tires: Array<{ productId: string; totalCents: number; imageUrl: string | null }> }> } = await call('getBookingVehicleCatalog', { params: { ...params, vehicleId }, query: { count: 4 } });
    expect(catalog.sizes.map((s) => s.size)).toEqual(['225/65R17', '225/60R18']);
    const tire = catalog.sizes[0]!.tires[0]!;
    const w: { windows: Array<{ start: string; end: string }> } = await call('listBookingWindows', { params, query: {} });
    const booked: { status: string; totalCents: number } = await call('createOnlineBooking', {
      params,
      body: {
        catalogTire: { productId: tire.productId, vehicleId },
        tireCount: 4,
        vehicle: { year: 2022, make: 'Toyota', model: 'RAV4', trim: 'XLE', tireSize: '225/65R17' },
        location: { address: { line1: '1 Bay St', city: 'Tampa', region: 'FL', postalCode: '33602', country: 'US' }, lat: 27.95, lng: -82.46 },
        window: w.windows[2]!,
        contact: { name: 'Vee Hicle', phone: '+18135550190' },
        quotedTotalCents: tire.totalCents,
      },
    });
    expect(booked).toMatchObject({ status: 'awaiting_card', totalCents: tire.totalCents });
  });
});
