import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { BookingSite, CreateOnlineBookingRequest, GeocodedAddress, OnlineBooking, PricedOffer } from '@lugsy/contracts';
import type { GeocodeAddress, Geocoder } from '@lugsy/maps-adapter';
import {
  addLocation,
  addVehicle,
  attachCardSetup,
  createCustomer,
  findOnlineBookingByKey,
  getBookingPage,
  getOnlineBooking,
  markOnlineBookingConfirmed,
  markOnlineBookingFailed,
  orgForBookingPage,
  publicView,
  startOnlineBooking,
  type OnlineBookingRecord,
} from '@lugsy/booking';
import { getPublishedRuleSet, getTireOffer, listTireOffers, normalizeSize } from '@lugsy/catalog';
import { currentOrgFlags, inServiceArea, organizationProfile, type Tenancy, type Tx } from '@lugsy/core';
import { bookableWindows, holdWindow, largestRim, releaseHold, takeHoldForJob, type WindowSettings } from '@lugsy/dispatch';
import { bookQuote } from '@lugsy/jobs';
import { cardSetupByRef, checkCardSaved, getProviderAccount, linkCardToJob, removeCardSetup, startCardSetup, type PaymentGateway } from '@lugsy/money';
import { createQuote, decideQuote, previewPrice } from '@lugsy/quote';
import { ApiError } from '../errors';
import { addressNotFound, lookUp, mapsUnavailable } from '../maps';
import { catalogState, catalogTirePriceNow, resolveCatalogTire } from './catalog';

type GeocodedAddressView = z.infer<typeof GeocodedAddress>;

/*
 * Online booking, end to end. A customer picks tires and a window on an organization's booking page,
 * the window is held while they save a card with the payment provider, and the booking becomes a
 * customer, vehicle, location, quote and job in one transaction once the card is saved. That last step
 * runs from whichever arrives first: the customer's confirm call or the provider's webhook. Both lock
 * the booking row, so it happens once.
 *
 * Public requests carry no organization. The page's address names it, through a database function
 * that answers only for enabled pages; everything after runs inside that organization under
 * row-level security, as a system action (no signed-in user).
 */

export interface BookingFlowDeps {
  tenancy: Tenancy;
  payments: PaymentGateway;
  /** Address lookup. When set, a booking's map point comes from it, not from the browser. */
  geocoder?: Geocoder | null | undefined;
  /** The payment provider's publishable key, for its card form in the browser. Not secret. */
  paymentsPublicKey?: string | null | undefined;
}


const pageNotFound = () => new ApiError(404, 'booking.page_not_found', 'There is no booking page at this address');
const notAccepting = () => new ApiError(409, 'booking.not_accepting', 'This booking page is not taking bookings right now');

/** Runs `fn` inside the organization behind an enabled booking page. */
export async function withBookingPage<T>(deps: BookingFlowDeps, slug: string, correlationId: string, fn: (tx: Tx, orgId: string) => Promise<T>): Promise<T> {
  const orgId = await deps.tenancy.forPublic({ correlationId }, (tx) => orgForBookingPage(tx, slug));
  if (!orgId) throw pageNotFound();
  return deps.tenancy.forSystem({ orgId, correlationId }, (tx) => fn(tx, orgId));
}

interface PageContext {
  slug: string;
  name: string;
  currency: string;
  settings: WindowSettings;
}

/**
 * The page's settings. Customer requests need the page enabled; finishing a booking already started
 * does not, so switching the page off never strands a customer who has saved their card.
 */
async function pageContext(tx: Tx, opts: { requireEnabled: boolean } = { requireEnabled: true }): Promise<PageContext> {
  const page = await getBookingPage(tx);
  const org = await organizationProfile(tx);
  if (!page || !org || (opts.requireEnabled && !page.enabled)) throw pageNotFound();
  return {
    slug: page.slug,
    name: org.name,
    currency: org.currency,
    settings: { windowMinutes: page.windowMinutes, jobsPerWindow: page.jobsPerWindow, leadMinutes: page.leadMinutes, horizonDays: page.horizonDays, holdMinutes: page.holdMinutes, timeZone: org.timeZone },
  };
}

/** Takes bookings only with a published price list and a payment account that can take charges. */
async function accepting(tx: Tx): Promise<boolean> {
  const [rules, account] = await Promise.all([getPublishedRuleSet(tx), getProviderAccount(tx)]);
  return rules !== null && account !== null && account.chargesEnabled;
}

export async function bookingSite(tx: Tx): Promise<BookingSite> {
  const page = await pageContext(tx);
  return {
    slug: page.slug,
    name: page.name,
    currency: page.currency,
    timeZone: page.settings.timeZone,
    accepting: await accepting(tx),
    windowMinutes: page.settings.windowMinutes,
    horizonDays: page.settings.horizonDays,
    website: (await currentOrgFlags(tx)).has('booking_site'),
    ...(await catalogState(tx).then((c) => ({ vehicleSearch: c !== null, wheels: c?.wheels ?? false, catalogSample: c?.source.kind === 'sample' }))),
  };
}

/** Where an address is, and whether the company works there. Needs the page switched on, like the rest of the flow. */
export async function locateAddress(tx: Tx, geocoder: Geocoder | null, address: GeocodeAddress): Promise<GeocodedAddressView> {
  await pageContext(tx);
  if (!geocoder) throw mapsUnavailable();
  const point = await lookUp(geocoder, address);
  if (!point) throw addressNotFound();
  return { ...point, inServiceArea: await inServiceArea(tx, point) };
}

/**
 * Staging only: finishes the test provider's pretend card form for this booking. Refused unless the
 * client secret belongs to this booking's card, so it cannot complete anyone else's.
 */
export async function completeTestCardForBooking(
  tx: Tx,
  completeTestCard: ((clientSecret: string, nowMs: number) => boolean) | null,
  bookingId: string,
  clientSecret: string,
  nowMs: number,
): Promise<{ saved: true }> {
  if (!completeTestCard) throw new ApiError(404, 'booking.test_card_unavailable', 'Test cards work only with the test payment provider');
  const setupRef = /^(.+)_secret_test$/.exec(clientSecret)?.[1];
  const setup = setupRef ? await cardSetupByRef(tx, 'test', setupRef) : null;
  if (!setup || setup.bookingId !== bookingId) throw new ApiError(404, 'booking.not_found', 'Booking not found');
  if (!completeTestCard(clientSecret, nowMs)) throw new ApiError(409, 'booking.card_incomplete', 'That card form has expired', 'Start the booking again.');
  return { saved: true };
}

const describeTire = (o: { brand: string; model: string; size: string }) => `${o.brand} ${o.model} ${o.size}`;

/** Active offers for a size, each priced in full with the published price list, cheapest first. */
export async function pricedOffers(tx: Tx, size: string, count: number): Promise<{ currency: string; items: PricedOffer[] }> {
  const page = await pageContext(tx);
  const offers = await listTireOffers(tx, { size, active: true });
  const items: PricedOffer[] = [];
  for (const o of offers) {
    const priced = await previewPrice(tx, { tirePriceCents: o.unitPriceCents, tireCount: count, tireDescription: describeTire(o) });
    if (!priced.ok) throw notAccepting();
    if (priced.currency !== o.currency) continue; // an offer in another currency than the price list is never shown
    items.push({
      offerId: o.id,
      brand: o.brand,
      model: o.model,
      size: o.size,
      season: o.season,
      unitPriceCents: o.unitPriceCents,
      lines: priced.lines.map(({ kind, code, description, quantity, unitCents, totalCents }) => ({ kind, code, description, quantity, unitCents, totalCents })),
      subtotalCents: priced.subtotalCents,
      taxCents: priced.taxCents,
      totalCents: priced.totalCents,
    });
  }
  items.sort((a, b) => a.totalCents - b.totalCents || a.offerId.localeCompare(b.offerId));
  return { currency: page.currency, items };
}

export async function openWindows(tx: Tx, query: { size?: string | undefined; from?: string | undefined; days: number }) {
  const page = await pageContext(tx);
  const windows = await bookableWindows(tx, page.settings, { firstDay: query.from, days: query.days, rim: largestRim(query.size, null) });
  return { timeZone: page.settings.timeZone, windows };
}

/** A stable fingerprint of a booking request, so a reused Idempotency-Key with a different body is refused. */
export const requestHash = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

type CreateBody = z.output<typeof CreateOnlineBookingRequest>;

/**
 * Holds a window and starts saving the customer's card. Retry-safe: the same Idempotency-Key returns
 * the same booking and the same card form.
 */
export async function createBooking(tx: Tx, deps: BookingFlowDeps, idempotencyKey: string, body: CreateBody) {
  const hash = requestHash(body);
  const existing = await findOnlineBookingByKey(tx, idempotencyKey);
  if (existing) {
    if (existing.requestHash !== hash) throw new ApiError(422, 'request.idempotency_key_reused', 'Idempotency-Key reused', 'This key was already used for a different booking.');
    return withCard(tx, deps, existing);
  }

  const page = await pageContext(tx);
  if (!(await accepting(tx))) throw notAccepting();

  // The tire: one of the company's offers, or a catalog tire for a catalog vehicle (ADR 0035).
  const tire = await chosenTire(tx, body);
  // With address lookup on, the technician is sent to where the address is, not to a point the browser sent.
  let location = body.location;
  if (deps.geocoder) {
    const point = await lookUp(deps.geocoder, body.location.address);
    if (!point) throw addressNotFound();
    location = { ...body.location, lat: point.lat, lng: point.lng };
  }
  if (!(await inServiceArea(tx, location))) throw new ApiError(422, 'booking.out_of_area', 'That address is outside the service area');

  const description = tire.description;
  const priced = await previewPrice(tx, { tirePriceCents: tire.unitPriceCents, tireCount: body.tireCount, tireDescription: description });
  if (!priced.ok) throw notAccepting();
  if (priced.totalCents !== body.quotedTotalCents) {
    throw new ApiError(409, 'booking.price_changed', 'The price has changed', `The total is now ${priced.totalCents} cents. Show the new price and ask again.`);
  }

  const hold = await holdWindow(tx, page.settings, body.window, largestRim(body.vehicle.tireSize, null));
  if (!hold.ok) {
    throw hold.reason === 'window_full'
      ? new ApiError(409, 'booking.window_unavailable', 'That window has just filled up', 'Choose another window.')
      : new ApiError(422, 'booking.window_not_offered', 'That window is not offered', 'Choose one of the windows this page lists.');
  }

  const booking = await startOnlineBooking(tx, {
    idempotencyKey,
    requestHash: hash,
    window: body.window,
    offerId: tire.offerId,
    tireProductId: tire.catalogProductId,
    tireCount: body.tireCount,
    unitPriceCents: tire.unitPriceCents,
    totalCents: priced.totalCents,
    currency: priced.currency,
    holdId: hold.holdId,
    expiresAt: hold.expiresAt,
    details: {
      contact: body.contact,
      marketingOk: body.marketingOk,
      vehicle: { ...body.vehicle, ...(tire.fitment ? { fitment: tire.fitment } : {}) },
      location,
      tire: { description, productId: tire.productId },
    },
  });
  return withCard(tx, deps, booking);
}

interface ChosenTire {
  offerId: string | null;
  catalogProductId: string | null;
  /** The catalog product the quote line points at, when known. */
  productId: string | null;
  unitPriceCents: number;
  description: string;
  fitment: { source: string; ref: string } | null;
}

async function chosenTire(tx: Tx, body: CreateBody): Promise<ChosenTire> {
  if (body.catalogTire) {
    const c = await resolveCatalogTire(tx, body.catalogTire, body.vehicle.tireSize);
    return { offerId: null, catalogProductId: c.tire.id, productId: c.tire.id, unitPriceCents: c.unitPriceCents, description: c.description, fitment: { source: c.vehicle.source, ref: c.vehicle.sourceRef } };
  }
  const offer = body.offerId ? await getTireOffer(tx, body.offerId) : null;
  if (!offer || !offer.active) throw new ApiError(422, 'booking.offer_not_found', 'That tire is not offered here');
  if (offer.size !== normalizeSize(body.vehicle.tireSize)) {
    throw new ApiError(422, 'booking.size_mismatch', 'That tire does not fit this vehicle', `The vehicle takes ${body.vehicle.tireSize}; this tire is ${offer.size}.`);
  }
  return { offerId: offer.id, catalogProductId: null, productId: offer.productId, unitPriceCents: offer.unitPriceCents, description: describeTire(offer), fitment: null };
}

async function withCard(tx: Tx, deps: BookingFlowDeps, booking: OnlineBookingRecord) {
  if (booking.status !== 'awaiting_card') return { ...publicView(booking), cardSetup: null };
  const card = await startCardSetup(tx, deps.payments, booking.id);
  if (!card.ok) throw notAccepting();
  if (booking.cardSetupId !== card.cardSetupId) await attachCardSetup(tx, booking.id, card.cardSetupId);
  const hasForm = card.provider !== 'test';
  return {
    ...publicView(booking),
    cardSetup: { provider: card.provider, clientSecret: card.clientSecret, publicKey: hasForm ? (deps.paymentsPublicKey ?? null) : null, account: hasForm ? card.accountRef : null },
  };
}

/**
 * The customer says the card is saved. Checks with the provider (the webhook may not have arrived)
 * and books the job. A booking that cannot be booked any more ends as failed, with the reason.
 */
export async function confirmBooking(tx: Tx, deps: BookingFlowDeps, bookingId: string): Promise<OnlineBooking> {
  const booking = await getOnlineBooking(tx, bookingId, { lock: true });
  if (!booking) throw new ApiError(404, 'booking.not_found', 'Booking not found');
  if (booking.status !== 'awaiting_card') return publicView(booking);
  if (!booking.cardSetupId) throw new ApiError(409, 'booking.card_incomplete', 'The card has not been saved yet');
  const card = await checkCardSaved(tx, deps.payments, booking.cardSetupId);
  if (card === 'processing' || card === 'incomplete') {
    throw new ApiError(409, 'booking.card_incomplete', 'The card has not been saved yet', card === 'processing' ? 'The card is still being checked; try again in a moment.' : 'Finish the card form first.');
  }
  if (card === 'removed') return publicView(await fail(tx, booking, 'card_removed'));
  return publicView(await finalize(tx, booking));
}

/**
 * Locks the booking a card setup belongs to. The webhook calls this before touching the card, so both
 * paths lock in the same order (booking, then card) and a confirm racing a webhook cannot deadlock.
 */
export async function lockBookingOfCard(tx: Tx, provider: string, setupRef: string): Promise<void> {
  const setup = await cardSetupByRef(tx, provider, setupRef);
  if (setup) await getOnlineBooking(tx, setup.bookingId, { lock: true });
}

/** Called by the provider webhook once a card is saved: books the job if the booking is still waiting. */
export async function confirmFromWebhook(tx: Tx, bookingId: string): Promise<OnlineBooking | null> {
  const booking = await getOnlineBooking(tx, bookingId, { lock: true });
  if (!booking || booking.status !== 'awaiting_card') return booking ? publicView(booking) : null;
  return publicView(await finalize(tx, booking));
}

async function fail(tx: Tx, booking: OnlineBookingRecord, code: string): Promise<OnlineBookingRecord> {
  await releaseHold(tx, booking.holdId);
  if (booking.cardSetupId) await removeCardSetup(tx, booking.cardSetupId);
  return markOnlineBookingFailed(tx, booking.id, code);
}

/** Books the job. The booking row is locked by the caller. */
async function finalize(tx: Tx, booking: OnlineBookingRecord): Promise<OnlineBookingRecord> {
  const details = booking.details;
  if (!details || !booking.cardSetupId) throw new Error(`online booking ${booking.id} has no details or card to book with`);
  const page = await pageContext(tx, { requireEnabled: false });

  const now = (await tx.query<{ now: Date }>('select now() as now')).rows[0]?.now.getTime() ?? 0;
  if (Date.parse(booking.window.start) <= now) return fail(tx, booking, 'expired');

  // The price list (and, for a catalog tire, its list price or the catalog rules) may have changed since the
  // customer saw the price. Refuse rather than charge another amount.
  if (booking.tireProductId && (await catalogTirePriceNow(tx, booking.tireProductId)) !== booking.unitPriceCents) return fail(tx, booking, 'price_changed');
  const priced = await previewPrice(tx, { tirePriceCents: booking.unitPriceCents, tireCount: booking.tireCount, tireDescription: details.tire.description });
  if (!priced.ok || priced.totalCents !== booking.totalCents || priced.currency !== booking.currency) return fail(tx, booking, 'price_changed');

  const taken = await takeHoldForJob(tx, page.settings, booking.holdId);
  if (!taken.ok) return fail(tx, booking, taken.reason === 'window_full' ? 'window_taken' : 'hold_lost');

  // A new customer record each time: matching on an unverified phone or email would let anyone attach
  // to someone else's record. The duplicate check flags possible matches for the office instead.
  const customer = await createCustomer(tx, { name: details.contact.name, phone: details.contact.phone, email: details.contact.email ?? null, marketingOk: details.marketingOk, textsOk: details.contact.textUpdates ?? false, allowDuplicate: true });
  if (!customer.ok) throw new Error('creating the customer for an online booking failed');
  const customerId = customer.customer.id;
  const vehicle = await addVehicle(
    tx,
    customerId,
    { year: details.vehicle.year, make: details.vehicle.make, model: details.vehicle.model, trim: details.vehicle.trim, frontTireSize: details.vehicle.tireSize },
    { fitment: details.vehicle.fitment },
  );
  const location = await addLocation(tx, customerId, { label: 'Online booking', address: details.location.address, lat: details.location.lat, lng: details.location.lng, siteNotes: details.location.siteNotes });
  if (!vehicle || !location) throw new Error('adding the vehicle or location for an online booking failed');

  const quote = await createQuote(tx, {
    customerId,
    vehicleId: vehicle.id,
    tire: { description: details.tire.description, unitPriceCents: booking.unitPriceCents, ...(details.tire.productId ? { productId: details.tire.productId } : {}) },
    tireCount: booking.tireCount,
  });
  if (!quote.ok) throw new Error(`quoting an online booking failed: ${quote.reason}`);
  if (quote.quote.totalCents !== booking.totalCents) throw new Error('the quote does not match the price the customer saw');
  const accepted = await decideQuote(tx, quote.quote.id, quote.quote.version, 'accepted');
  if (!accepted.ok) throw new Error('accepting the online booking quote failed');

  const job = await bookQuote(tx, { quoteId: quote.quote.id, locationId: location.id, vehicleId: vehicle.id, window: booking.window });
  if (!job.ok) {
    if (job.reason === 'window_in_past') return fail(tx, booking, 'expired');
    throw new Error(`booking the online job failed: ${job.reason}`);
  }
  await linkCardToJob(tx, booking.cardSetupId, job.jobId);
  return markOnlineBookingConfirmed(tx, booking.id, { customerId, jobId: job.jobId });
}

export async function bookingStatus(tx: Tx, bookingId: string): Promise<OnlineBooking> {
  const booking = await getOnlineBooking(tx, bookingId);
  if (!booking) throw new ApiError(404, 'booking.not_found', 'Booking not found');
  return publicView(booking);
}
