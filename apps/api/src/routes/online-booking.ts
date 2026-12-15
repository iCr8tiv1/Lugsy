import { endpoints } from '@lugsy/contracts';
import { getBookingPage, setBookingPage } from '@lugsy/booking';
import { createTireOffer, listTireOffers, updateTireOffer } from '@lugsy/catalog';
import type { ApiDeps } from '../deps';
import { ApiError } from '../errors';
import { bookingVehicleCatalog, bookingVehicles } from '../online-booking/catalog';
import { bookingSite, bookingStatus, completeTestCardForBooking, confirmBooking, createBooking, locateAddress, openWindows, pricedOffers, withBookingPage } from '../online-booking/flow';
import type { createRouter } from '../router';
import { bookingCount } from '../telemetry';

/** Online booking: the organization's page and tire offers, and the public booking flow. */
export function onlineBookingRoutes(route: ReturnType<typeof createRouter>, deps: ApiDeps): void {
  // The organization's side --------------------------------------------

  route(endpoints.getBookingPage, async (_input, ctx) => {
    const page = await getBookingPage(ctx.org().tx);
    if (!page) throw new ApiError(404, 'booking.page_missing', 'No booking page yet');
    return page;
  });

  route(endpoints.setBookingPage, async ({ body }, ctx) => {
    const r = await setBookingPage(ctx.org().tx, body);
    if (r.ok) return r.page;
    switch (r.reason) {
      case 'slug_taken':
        throw new ApiError(409, 'booking.page_slug_taken', 'That address is taken', 'Choose another slug.');
      case 'version_required':
        throw new ApiError(422, 'booking.page_version_required', 'Send the version you last read to change the page');
      case 'version_conflict':
        throw new ApiError(409, 'booking.page_version_conflict', 'Someone else changed the booking page', `Current version is ${r.currentVersion}. Reload and try again.`);
    }
  });

  route(endpoints.listTireOffers, async ({ query }, ctx) => ({ items: await listTireOffers(ctx.org().tx, query) }));

  route(endpoints.createTireOffer, async ({ body }, ctx) => {
    const r = await createTireOffer(ctx.org().tx, body);
    if (r.ok) return r.offer;
    throw new ApiError(422, 'tire.not_found', 'That tire is not in the catalog');
  });

  route(endpoints.updateTireOffer, async ({ params, body }, ctx) => {
    const r = await updateTireOffer(ctx.org().tx, params.offerId, body);
    if (r.ok) return r.offer;
    if (r.reason === 'not_found') throw new ApiError(404, 'tire.offer_not_found', 'Tire offer not found');
    throw new ApiError(409, 'tire.offer_version_conflict', 'Someone else changed this offer', `Current version is ${r.currentVersion}. Reload and try again.`);
  });

  // The customer's side (no sign-in) ------------------------------------

  route(endpoints.getBookingSite, async ({ params }, ctx) => withBookingPage(deps, params.slug, ctx.correlationId, (tx) => bookingSite(tx)));

  route(endpoints.listBookingOffers, async ({ params, query }, ctx) =>
    withBookingPage(deps, params.slug, ctx.correlationId, async (tx) => ({ size: query.size, count: query.count, ...(await pricedOffers(tx, query.size, query.count)) })),
  );

  route(endpoints.listBookingVehicles, async ({ params, query }, ctx) => withBookingPage(deps, params.slug, ctx.correlationId, (tx) => bookingVehicles(tx, query)));

  route(endpoints.getBookingVehicleCatalog, async ({ params, query }, ctx) =>
    withBookingPage(deps, params.slug, ctx.correlationId, (tx) => bookingVehicleCatalog(tx, params.vehicleId, query.count)),
  );

  route(endpoints.listBookingWindows, async ({ params, query }, ctx) => withBookingPage(deps, params.slug, ctx.correlationId, (tx) => openWindows(tx, query)));

  route(endpoints.createOnlineBooking, async ({ params, body }, ctx) => {
    // Each booking holds a window for a while, so starting them is limited per address on top of the
    // general limit. A retried booking (same key) still counts; the limit allows a few retries a minute.
    const rate = deps.rateLimiter.take(`booking:${ctx.clientAddress}`, deps.limits.bookingsPerMinute ?? 3, deps.now());
    if (!rate.allowed) throw new ApiError(429, 'booking.too_many', 'Too many bookings from this address', `Try again in ${rate.retryAfterSeconds} seconds.`);
    const created = await withBookingPage(deps, params.slug, ctx.correlationId, (tx) => createBooking(tx, deps, ctx.idempotencyKey ?? '', body));
    bookingCount.add(1, { outcome: 'requested' });
    return created;
  });

  route(endpoints.confirmOnlineBooking, async ({ params }, ctx) => {
    const booking = await withBookingPage(deps, params.slug, ctx.correlationId, (tx) => confirmBooking(tx, deps, params.bookingId));
    bookingCount.add(1, { outcome: booking.failureCode ? `failed:${booking.failureCode}` : booking.status });
    return booking;
  });

  route(endpoints.geocodeBookingAddress, async ({ params, query }, ctx) => {
    // Each lookup costs money past the provider's free allowance: limit them per address on top of the general limit.
    const rate = deps.rateLimiter.take(`geocode:${ctx.clientAddress}`, deps.limits.geocodesPerMinute ?? 20, deps.now());
    if (!rate.allowed) throw new ApiError(429, 'booking.too_many', 'Too many address lookups from this address', `Try again in ${rate.retryAfterSeconds} seconds.`);
    return withBookingPage(deps, params.slug, ctx.correlationId, (tx) => locateAddress(tx, deps.geocoder ?? null, query));
  });

  route(endpoints.completeTestCard, async ({ params, body }, ctx) =>
    withBookingPage(deps, params.slug, ctx.correlationId, (tx) => completeTestCardForBooking(tx, deps.completeTestCard ?? null, params.bookingId, body.clientSecret, deps.now())),
  );

  route(endpoints.getOnlineBooking, async ({ params }, ctx) => withBookingPage(deps, params.slug, ctx.correlationId, (tx) => bookingStatus(tx, params.bookingId)));
}
