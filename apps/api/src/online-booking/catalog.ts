import type { z } from 'zod';
import type { BookingVehicleCatalog, BookingVehicles, CatalogPricing, CatalogTireView, CatalogWheelView } from '@lugsy/contracts';
import {
  catalogSellPrice,
  catalogSourceInUse,
  catalogTire,
  catalogVehicle,
  getPublishedRuleSet,
  isFeatured,
  normalizeSize,
  vehicleChoices,
  vehicleMatches,
  type CatalogTireRecord,
  type CatalogVehicleRecord,
  type CatalogWheelRecord,
} from '@lugsy/catalog';
import { currentOrgFlags, organizationProfile, type Tx } from '@lugsy/core';
import { previewPricer, type PricePreview } from '@lugsy/quote';
import { ApiError } from '../errors';

/*
 * The vehicle catalog on a booking page (ADR 0035): pick a vehicle, see what fits, each option priced
 * in full by the company's catalog rules and price list. Composes the catalog module (what fits, unit
 * prices) with the quote module (totals), the same pricing a booking is checked against.
 */

export interface CatalogState {
  /** The catalog source companies read now, its kind, and the company's catalog pricing. */
  source: { code: string; kind: 'sample' | 'provider' };
  pricing: CatalogPricing;
  wheels: boolean;
}

/** Whether the vehicle catalog is on for this company: its flag, a catalog to read, and catalog prices published. */
export async function catalogState(tx: Tx): Promise<CatalogState | null> {
  const flags = await currentOrgFlags(tx);
  if (!flags.has('catalog_vehicle_search')) return null;
  const [source, rules] = [await catalogSourceInUse(tx), await getPublishedRuleSet(tx)];
  if (!source || !rules?.rules.catalog) return null;
  return { source, pricing: rules.rules.catalog, wheels: flags.has('catalog_wheels') };
}

const catalogOff = () => new ApiError(404, 'booking.catalog_off', 'This booking page does not look tires up by vehicle', 'Enter the tire size instead.');
const vehicleNotFound = () => new ApiError(404, 'booking.vehicle_not_found', 'That vehicle is not in the catalog', 'Pick the vehicle again.');
const notAccepting = () => new ApiError(409, 'booking.not_accepting', 'This booking page is not taking bookings right now');

export async function bookingVehicles(tx: Tx, query: { year?: number | undefined; make?: string | undefined; model?: string | undefined }): Promise<z.infer<typeof BookingVehicles>> {
  const state = await catalogState(tx);
  if (!state) throw catalogOff();
  return vehicleChoices(tx, state.source.code, query);
}

/** A catalog vehicle from the source the company reads now, or a 404. */
async function vehicleInUse(tx: Tx, state: CatalogState, vehicleId: string): Promise<CatalogVehicleRecord> {
  const vehicle = await catalogVehicle(tx, vehicleId);
  if (!vehicle || vehicle.source !== state.source.code) throw vehicleNotFound();
  return vehicle;
}

export const describeCatalogTire = (t: { brand: string; model: string; size: string }) => `${t.brand} ${t.model} ${t.size}`;
const describeWheel = (w: CatalogWheelRecord) => `${w.brand} ${w.model} ${w.diameterIn}x${w.widthIn} ${w.finish}`;

const MAX_TIRES_PER_SIZE = 12;
const MAX_WHEELS = 12;
const MAX_PACKAGES = 12;

/** The customer's view of a price: every line, no internal product ids. */
const pricedLines = (p: Extract<PricePreview, { ok: true }>) => ({
  lines: p.lines.map(({ kind, code, description, quantity, unitCents, totalCents }) => ({ kind, code, description, quantity, unitCents, totalCents })),
  subtotalCents: p.subtotalCents,
  taxCents: p.taxCents,
  totalCents: p.totalCents,
});

/** Featured brands first, then cheapest, then by id so the order never wobbles. */
const byFeaturedThenTotal = <T extends { featured: boolean; totalCents: number; productId: string }>(a: T, b: T) =>
  Number(b.featured) - Number(a.featured) || a.totalCents - b.totalCents || a.productId.localeCompare(b.productId);

export async function bookingVehicleCatalog(tx: Tx, vehicleId: string, count: number): Promise<z.infer<typeof BookingVehicleCatalog>> {
  const state = await catalogState(tx);
  if (!state) throw catalogOff();
  const vehicle = await vehicleInUse(tx, state, vehicleId);
  const org = await organizationProfile(tx);
  if (!org) throw notAccepting();
  const currency = org.currency;
  const price = await previewPricer(tx);
  const matches = await vehicleMatches(tx, vehicle, { wheels: state.wheels });

  const tireView = (t: CatalogTireRecord): z.infer<typeof CatalogTireView> => ({
    productId: t.id, brand: t.brand, model: t.model, size: t.size, season: t.season, loadIndex: t.loadIndex, speedRating: t.speedRating, utqg: t.utqg,
    imageUrl: t.imageUrl, featured: isFeatured(t.brand, state.pricing), unitPriceCents: catalogSellPrice(t.listCents, state.pricing, 'tire'),
  });
  const wheelView = (w: CatalogWheelRecord, hubRings: boolean): z.infer<typeof CatalogWheelView> => ({
    productId: w.id, brand: w.brand, model: w.model, finish: w.finish, diameterIn: w.diameterIn, widthIn: w.widthIn, offsetMm: w.offsetMm, hubRings,
    imageUrl: w.imageUrl, featured: isFeatured(w.brand, state.pricing), unitPriceCents: catalogSellPrice(w.listCents, state.pricing, 'wheel'),
  });
  // A product priced in another currency than the company's is never shown.
  const sameCurrency = (x: { currency: string }) => x.currency === currency;
  const priced = (p: PricePreview) => {
    if (!p.ok) throw notAccepting();
    return p;
  };

  const sizes = matches.sizes.map((s) => ({
    position: s.position,
    size: s.size,
    oe: s.oe,
    tires: s.tires
      .filter(sameCurrency)
      .map((t) => {
        const view = tireView(t);
        return { ...view, ...pricedLines(priced(price({ tirePriceCents: view.unitPriceCents, tireCount: count, tireDescription: describeCatalogTire(t) }))) };
      })
      .sort(byFeaturedThenTotal)
      .slice(0, MAX_TIRES_PER_SIZE),
  }));

  const wheels = matches.wheels
    .filter((m) => sameCurrency(m.wheel))
    .map((m) => {
      const view = wheelView(m.wheel, m.hubRings);
      return { ...view, ...pricedLines(priced(price({ tirePriceCents: 0, tireCount: 0, tireDescription: '', wheel: { unitCents: view.unitPriceCents, count, description: describeWheel(m.wheel) } }))) };
    })
    .sort(byFeaturedThenTotal)
    .slice(0, MAX_WHEELS);

  const packages = matches.packages
    .filter((m) => sameCurrency(m.wheel))
    .flatMap((m) => {
      // One tire per package: a featured brand if there is one, else the cheapest.
      const tire = m.tires
        .filter(sameCurrency)
        .map(tireView)
        .sort((a, b) => Number(b.featured) - Number(a.featured) || a.unitPriceCents - b.unitPriceCents || a.productId.localeCompare(b.productId))[0];
      if (!tire) return [];
      const wheel = wheelView(m.wheel, m.hubRings);
      const p = priced(price({ tirePriceCents: tire.unitPriceCents, tireCount: count, tireDescription: describeCatalogTire(tire), wheel: { unitCents: wheel.unitPriceCents, count, description: describeWheel(m.wheel) } }));
      return [{ sort: { featured: wheel.featured || tire.featured, totalCents: p.totalCents, productId: wheel.productId }, item: { wheel, tire, diameterChangePercent: Math.round(m.diameterChange * 1000) / 10, ...pricedLines(p) } }];
    })
    .sort((a, b) => byFeaturedThenTotal(a.sort, b.sort))
    .slice(0, MAX_PACKAGES)
    .map((x) => x.item);

  return {
    vehicle: { id: vehicle.id, year: vehicle.year, make: vehicle.make, model: vehicle.model, trim: vehicle.trim, boltPattern: vehicle.boltPattern, staggered: vehicle.staggered },
    count,
    currency,
    sample: state.source.kind === 'sample',
    sizes,
    wheels,
    packages,
  };
}

/**
 * The catalog tire a booking names, checked against the vehicle it is for, and its price now under the
 * company's catalog rules. Throws the customer-facing refusal when it does not fit or is gone.
 */
export async function resolveCatalogTire(
  tx: Tx,
  pick: { productId: string; vehicleId: string },
  tireSize: string,
): Promise<{ tire: CatalogTireRecord; vehicle: CatalogVehicleRecord; unitPriceCents: number; description: string }> {
  const state = await catalogState(tx);
  if (!state) throw catalogOff();
  const vehicle = await vehicleInUse(tx, state, pick.vehicleId);
  const tire = await catalogTire(tx, pick.productId);
  if (!tire || tire.source !== state.source.code) throw new ApiError(422, 'booking.offer_not_found', 'That tire is not offered here');
  const size = normalizeSize(tireSize);
  const fits = vehicle.sizes.some((s) => normalizeSize(s.size) === size);
  if (tire.size !== size || !fits) {
    throw new ApiError(422, 'booking.size_mismatch', 'That tire does not fit this vehicle', `The vehicle takes ${vehicle.sizes.map((s) => s.size).join(' or ')}; this tire is ${tire.size}.`);
  }
  const org = await organizationProfile(tx);
  if (!org || tire.currency !== org.currency) throw new ApiError(422, 'booking.offer_not_found', 'That tire is not offered here');
  return { tire, vehicle, unitPriceCents: catalogSellPrice(tire.listCents, state.pricing, 'tire'), description: describeCatalogTire(tire) };
}

/**
 * The price a catalog tire sells at now under the published price list, or null when the list has no
 * catalog prices or the tire is gone (the booking then fails as price_changed). Finishing a booking does
 * not need the catalog flag: switching it off never strands a customer who has saved their card.
 */
export async function catalogTirePriceNow(tx: Tx, productId: string): Promise<number | null> {
  const rules = await getPublishedRuleSet(tx);
  const tire = rules?.rules.catalog ? await catalogTire(tx, productId) : null;
  if (!rules?.rules.catalog || !tire) return null;
  return catalogSellPrice(tire.listCents, rules.rules.catalog, 'tire');
}
