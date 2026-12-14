import { z } from 'zod';
import { CurrencyCode } from '../money';
import { Address, Email, Phone, TireSize } from './customers';
import { defineEndpoint } from './endpoint';
import { TimeWindow } from './jobs';
import { QuoteLineView } from './quotes';

const id = z.uuid();
const timestamp = z.iso.datetime();
const version = z.number().int().positive();
const cents = z.number().int().nonnegative();
const text = (max: number) => z.string().trim().min(1).max(max);

// Booking page (set up by the organization) ------------------------------

const RESERVED_SLUGS = new Set(['admin', 'api', 'app', 'book', 'booking', 'help', 'login', 'lugsy', 'signup', 'support', 'www']);

/** The address of an organization's booking page: lugsy.com/book/{slug}. Lowercase letters, digits, dashes. */
export const BookingSlug = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/, 'Use 3 to 40 lowercase letters, digits or dashes, not starting or ending with a dash')
  .refine((s) => !RESERVED_SLUGS.has(s), 'That address is reserved');

export const BookingPageSettings = z.object({
  /** Arrival windows offered to customers, in minutes: 120 means 8–10, 10–12 and so on. */
  windowMinutes: z.number().int().min(60).max(480).multipleOf(30).default(120),
  /** How soon the earliest window may start, in minutes from now. */
  leadMinutes: z.number().int().min(0).max(10_080).default(240),
  /** How many days ahead customers can book. */
  horizonDays: z.number().int().min(1).max(60).default(14),
  /** Jobs one technician can take in one window. */
  jobsPerWindow: z.number().int().min(1).max(8).default(1),
  /** How long a window is held while the customer saves a card, in minutes. */
  holdMinutes: z.number().int().min(5).max(60).default(15),
});

export const BookingPage = BookingPageSettings.extend({
  slug: BookingSlug,
  enabled: z.boolean(),
  updatedAt: timestamp,
  version,
});

export const SetBookingPageRequest = BookingPageSettings.extend({
  slug: BookingSlug,
  enabled: z.boolean(),
  /** The version you last read; omit only when creating the page. */
  version: version.optional(),
});

// Tire offers (what the booking page sells) ------------------------------

export const TireSeason = z.enum(['all_season', 'all_weather', 'summer', 'winter', 'all_terrain']);

export const TireOffer = z.object({
  id,
  brand: z.string(),
  model: z.string(),
  size: TireSize,
  season: TireSeason,
  /** Selling price per tire. Quotes copy it, so changing it never changes a booked job. */
  unitPriceCents: cents,
  currency: CurrencyCode,
  active: z.boolean(),
  /** The tire in the shared catalog, when known. */
  productId: id.nullable(),
  updatedAt: timestamp,
  version,
});

export const CreateTireOfferRequest = z.object({
  brand: text(60),
  model: text(80),
  size: TireSize,
  season: TireSeason,
  unitPriceCents: z.number().int().min(100).max(500_000),
  productId: id.optional(),
});

export const UpdateTireOfferRequest = z
  .object({
    version,
    brand: text(60).optional(),
    model: text(80).optional(),
    season: TireSeason.optional(),
    unitPriceCents: z.number().int().min(100).max(500_000).optional(),
    active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 1, 'Change at least one field');

export const ListTireOffersQuery = z.object({
  size: TireSize.optional(),
  active: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

// The customer's side -------------------------------------------------

export const BookingSite = z.object({
  slug: BookingSlug,
  name: z.string(),
  currency: CurrencyCode,
  timeZone: z.string(),
  /** False when the organization cannot take bookings right now (no price list or payment account). */
  accepting: z.boolean(),
  windowMinutes: z.number().int(),
  horizonDays: z.number().int(),
  /**
   * The organization's booking website is switched on (feature flag booking_site). The API flow works
   * either way; the website shows the booking form only when this is true.
   */
  website: z.boolean(),
  /** The vehicle catalog is on (flag catalog_vehicle_search, a catalog to read and catalog prices published). */
  vehicleSearch: z.boolean(),
  /** Wheels and packages are on too (flag catalog_wheels). */
  wheels: z.boolean(),
  /** The catalog is LUGSY's sample, not a provider's: the site says so. */
  catalogSample: z.boolean(),
});

export const BookingOffersQuery = z.object({
  size: TireSize,
  count: z.coerce.number().int().min(1).max(6).default(4),
});

export const PricedOffer = z.object({
  offerId: id,
  brand: z.string(),
  model: z.string(),
  size: TireSize,
  season: TireSeason,
  unitPriceCents: cents,
  lines: z.array(QuoteLineView.omit({ tireProductId: true })),
  subtotalCents: cents,
  taxCents: cents,
  totalCents: cents,
});

export const BookingOffers = z.object({ size: TireSize, count: z.number().int(), currency: CurrencyCode, items: z.array(PricedOffer) });

// The vehicle catalog (ADR 0035) ---------------------------------------------

/** Pick a vehicle one level at a time: no filters gives years; a year gives makes; then models; then trims. */
export const BookingVehiclesQuery = z.object({
  year: z.coerce.number().int().min(1950).max(2100).optional(),
  make: text(60).optional(),
  model: text(80).optional(),
});

export const BookingVehicles = z.object({
  level: z.enum(['year', 'make', 'model', 'trim']),
  /** At the trim level each option carries the catalog vehicle to look up. */
  options: z.array(z.object({ value: z.string(), label: z.string(), vehicleId: id.optional() })),
});

const PricedLines = {
  lines: z.array(QuoteLineView.omit({ tireProductId: true })),
  subtotalCents: cents,
  taxCents: cents,
  totalCents: cents,
};

export const CatalogTireView = z.object({
  productId: id,
  brand: z.string(),
  model: z.string(),
  size: TireSize,
  season: TireSeason,
  loadIndex: z.number().int().nullable(),
  speedRating: z.string().nullable(),
  utqg: z.string().nullable(),
  imageUrl: z.string().nullable(),
  /** A brand the company recommends (its featured brands). Shown first. */
  featured: z.boolean(),
  unitPriceCents: cents,
});

export const PricedCatalogTire = CatalogTireView.extend(PricedLines);

export const CatalogWheelView = z.object({
  productId: id,
  brand: z.string(),
  model: z.string(),
  finish: z.string(),
  diameterIn: z.number(),
  widthIn: z.number(),
  offsetMm: z.number().int(),
  /** The wheel's bore is wider than the hub: fitted with hub-centric rings (included in the wheel fitting). */
  hubRings: z.boolean(),
  imageUrl: z.string().nullable(),
  featured: z.boolean(),
  unitPriceCents: cents,
});

/** Wheels on their own: the customer's tires move onto them. */
export const PricedCatalogWheel = CatalogWheelView.extend(PricedLines);

/** New wheels with new tires, the tire size chosen to keep the factory overall diameter. */
export const PricedPackage = z.object({
  wheel: CatalogWheelView,
  tire: CatalogTireView,
  /** Overall diameter against the factory tire, in percent (1.5 = 1.5% taller). */
  diameterChangePercent: z.number(),
  ...PricedLines,
});

export const BookingVehicleCatalogQuery = z.object({
  count: z.coerce.number().int().min(1).max(6).default(4),
});

export const BookingVehicleCatalog = z.object({
  vehicle: z.object({
    id,
    year: z.number().int(),
    make: z.string(),
    model: z.string(),
    trim: z.string(),
    boltPattern: z.string(),
    /** Front and rear sizes differ: tires are sold per axle, and no wheels or packages are offered. */
    staggered: z.boolean(),
  }),
  count: z.number().int(),
  currency: CurrencyCode,
  /** From LUGSY's sample catalog: sample products and prices. */
  sample: z.boolean(),
  /** Factory sizes first, then sizes the maker also allows. Each lists the tires that fit, featured then cheapest. */
  sizes: z.array(z.object({ position: z.enum(['both', 'front', 'rear']), size: TireSize, oe: z.boolean(), tires: z.array(PricedCatalogTire) })),
  /** Empty unless the company sells wheels (flag catalog_wheels). */
  wheels: z.array(PricedCatalogWheel),
  packages: z.array(PricedPackage),
});

export const BookingWindowsQuery = z.object({
  /** The vehicle's tire size, so only vans that carry that wheel size count. */
  size: TireSize.optional(),
  /** First day to show, in the organization's time zone. Defaults to today. */
  from: z.iso.date().optional(),
  days: z.coerce.number().int().min(1).max(14).default(7),
});

export const BookingWindows = z.object({
  timeZone: z.string(),
  /** Windows with room left. Capacity numbers are not shown. */
  windows: z.array(z.object({ start: timestamp, end: timestamp })),
});

export const OnlineBookingStatus = z.enum(['awaiting_card', 'confirmed', 'expired', 'failed']);

export const CreateOnlineBookingRequest = z.object({
  /** One of the company's own tire offers. Send this or catalogTire. */
  offerId: id.optional(),
  /** A catalog tire for a catalog vehicle, priced by the company's catalog rules (ADR 0035). */
  catalogTire: z.object({ productId: id, vehicleId: id }).optional(),
  tireCount: z.number().int().min(1).max(6),
  vehicle: z.object({
    year: z.number().int().min(1950).max(2100).optional(),
    make: text(60),
    model: text(60),
    trim: text(80).optional(),
    tireSize: TireSize,
  }),
  location: z.object({
    address: Address,
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    siteNotes: text(500).optional(),
  }),
  window: TimeWindow,
  contact: z.object({
    name: text(120),
    phone: Phone,
    email: Email.optional(),
    /** The customer ticked "Text me updates about this booking". Off unless they did. */
    textUpdates: z.boolean().default(false),
  }),
  marketingOk: z.boolean().default(false),
  /** The total the customer was shown. If prices changed since, the booking is refused, not repriced. */
  quotedTotalCents: cents,
}).refine((b) => (b.offerId === undefined) !== (b.catalogTire === undefined), { message: 'Send either offerId or catalogTire', path: ['offerId'] });

export const OnlineBooking = z.object({
  id,
  status: OnlineBookingStatus,
  failureCode: z.string().nullable(),
  window: z.object({ start: timestamp, end: timestamp }),
  totalCents: cents,
  currency: CurrencyCode,
  /** The window is held until then; after it, an unconfirmed booking expires. */
  expiresAt: timestamp,
  confirmedAt: timestamp.nullable(),
});

export const CreatedOnlineBooking = OnlineBooking.extend({
  /** For the payment provider's own card form. The card is saved, not charged. Null once the booking is no longer waiting for it. */
  cardSetup: z
    .object({
      provider: z.string(),
      clientSecret: z.string(),
      /** The provider's publishable key for its card form. Not secret. Null where the provider has no form (test). */
      publicKey: z.string().nullable(),
      /** The organization's account with the provider, which the form saves the card to. Not secret. */
      account: z.string().nullable(),
    })
    .nullable(),
});

const slugParams = z.object({ slug: BookingSlug });
const bookingParams = z.object({ slug: BookingSlug, bookingId: id });

// Endpoints -------------------------------------------------------------

export const getBookingPage = defineEndpoint({
  operationId: 'getBookingPage',
  method: 'GET',
  path: '/v1/booking-page',
  summary: 'The organization’s online booking page settings',
  tags: ['online-booking'],
  permission: 'org.manage',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: BookingPage },
});

export const setBookingPage = defineEndpoint({
  operationId: 'setBookingPage',
  method: 'PUT',
  path: '/v1/booking-page',
  summary: 'Create or change the online booking page',
  tags: ['online-booking'],
  permission: 'org.manage',
  feature: null,
  sideEffects: true,
  request: { body: SetBookingPageRequest },
  response: { status: 200, body: BookingPage },
});

export const listTireOffers = defineEndpoint({
  operationId: 'listTireOffers',
  method: 'GET',
  path: '/v1/tire-offers',
  summary: 'Tires the organization sells online, with prices',
  tags: ['online-booking'],
  permission: 'pricing.preview',
  feature: null,
  sideEffects: false,
  request: { query: ListTireOffersQuery },
  response: { status: 200, body: z.object({ items: z.array(TireOffer) }) },
});

export const createTireOffer = defineEndpoint({
  operationId: 'createTireOffer',
  method: 'POST',
  path: '/v1/tire-offers',
  summary: 'Offer a tire on the booking page',
  tags: ['online-booking'],
  permission: 'pricing.publish',
  feature: null,
  sideEffects: true,
  request: { body: CreateTireOfferRequest },
  response: { status: 201, body: TireOffer },
});

export const updateTireOffer = defineEndpoint({
  operationId: 'updateTireOffer',
  method: 'PATCH',
  path: '/v1/tire-offers/{offerId}',
  summary: 'Change a tire offer’s price or details, or take it off the booking page',
  tags: ['online-booking'],
  permission: 'pricing.publish',
  feature: null,
  sideEffects: true,
  request: { params: z.object({ offerId: id }), body: UpdateTireOfferRequest },
  response: { status: 200, body: TireOffer },
});

export const getBookingSite = defineEndpoint({
  operationId: 'getBookingSite',
  method: 'GET',
  path: '/v1/public/booking/{slug}',
  summary: 'A booking page: who it books with and whether it is taking bookings',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: slugParams },
  response: { status: 200, body: BookingSite },
});

export const listBookingOffers = defineEndpoint({
  operationId: 'listBookingOffers',
  method: 'GET',
  path: '/v1/public/booking/{slug}/offers',
  summary: 'Tires for a size, each priced in full for the tire count',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: slugParams, query: BookingOffersQuery },
  response: { status: 200, body: BookingOffers },
});

export const listBookingVehicles = defineEndpoint({
  operationId: 'listBookingVehicles',
  method: 'GET',
  path: '/v1/public/booking/{slug}/vehicles',
  summary: 'Pick a vehicle: years, then makes, models and trims',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: slugParams, query: BookingVehiclesQuery },
  response: { status: 200, body: BookingVehicles },
});

export const getBookingVehicleCatalog = defineEndpoint({
  operationId: 'getBookingVehicleCatalog',
  method: 'GET',
  path: '/v1/public/booking/{slug}/vehicles/{vehicleId}/catalog',
  summary: 'The tires (and wheels and packages, where sold) that fit a vehicle, each priced in full',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: z.object({ slug: BookingSlug, vehicleId: id }), query: BookingVehicleCatalogQuery },
  response: { status: 200, body: BookingVehicleCatalog },
});

export const listBookingWindows = defineEndpoint({
  operationId: 'listBookingWindows',
  method: 'GET',
  path: '/v1/public/booking/{slug}/windows',
  summary: 'Arrival windows with room left',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: slugParams, query: BookingWindowsQuery },
  response: { status: 200, body: BookingWindows },
});

export const createOnlineBooking = defineEndpoint({
  operationId: 'createOnlineBooking',
  method: 'POST',
  path: '/v1/public/booking/{slug}/bookings',
  summary: 'Hold a window and start saving the customer’s card',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: true,
  request: { params: slugParams, body: CreateOnlineBookingRequest },
  response: { status: 201, body: CreatedOnlineBooking },
});

export const confirmOnlineBooking = defineEndpoint({
  operationId: 'confirmOnlineBooking',
  method: 'POST',
  path: '/v1/public/booking/{slug}/bookings/{bookingId}/confirm',
  summary: 'Book the job once the card is saved',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: true,
  request: { params: bookingParams },
  response: { status: 200, body: OnlineBooking },
});

export const getOnlineBooking = defineEndpoint({
  operationId: 'getOnlineBooking',
  method: 'GET',
  path: '/v1/public/booking/{slug}/bookings/{bookingId}',
  summary: 'Where a booking stands',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: bookingParams },
  response: { status: 200, body: OnlineBooking },
});

export type BookingPage = z.infer<typeof BookingPage>;
export type BookingPageSettings = z.infer<typeof BookingPageSettings>;
export type TireOffer = z.infer<typeof TireOffer>;
export type BookingSite = z.infer<typeof BookingSite>;
export type PricedOffer = z.infer<typeof PricedOffer>;
export type OnlineBooking = z.infer<typeof OnlineBooking>;
export type BookingOffers = z.infer<typeof BookingOffers>;
export type BookingVehicles = z.infer<typeof BookingVehicles>;
export type BookingVehicleCatalog = z.infer<typeof BookingVehicleCatalog>;
export type PricedCatalogTire = z.infer<typeof PricedCatalogTire>;
export type PricedCatalogWheel = z.infer<typeof PricedCatalogWheel>;
export type PricedPackage = z.infer<typeof PricedPackage>;
export type CatalogTireView = z.infer<typeof CatalogTireView>;
export type CatalogWheelView = z.infer<typeof CatalogWheelView>;
export type CreatedOnlineBooking = z.infer<typeof CreatedOnlineBooking>;

export const GeocodeQuery = z.object({
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1).max(100),
  region: z.string().trim().min(1).max(100),
  postalCode: z.string().trim().min(1).max(20),
  country: z.string().trim().length(2).default('US'),
});
export const GeocodedAddress = z.object({
  lat: z.number(),
  lng: z.number(),
  /** exact (a building), street, or area (postal code or town). */
  precision: z.enum(['exact', 'street', 'area']),
  /** Whether the company works there. Booking an address outside is refused. */
  inServiceArea: z.boolean(),
});

export type GeocodedAddress = z.infer<typeof GeocodedAddress>;

export const geocodeBookingAddress = defineEndpoint({
  operationId: 'geocodeBookingAddress',
  method: 'GET',
  path: '/v1/public/booking/{slug}/geocode',
  summary: 'Where an address is on the map, and whether this company works there',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: slugParams, query: GeocodeQuery },
  response: { status: 200, body: GeocodedAddress },
});

export const completeTestCard = defineEndpoint({
  operationId: 'completeTestCard',
  method: 'POST',
  path: '/v1/public/booking/{slug}/bookings/{bookingId}/test-card',
  summary: 'Staging only: finish the pretend card form of the test payment provider',
  tags: ['public-booking'],
  permission: 'public',
  feature: null,
  sideEffects: true,
  request: { params: bookingParams, body: z.object({ clientSecret: z.string().min(10).max(200) }) },
  response: { status: 200, body: z.object({ saved: z.literal(true) }) },
});
