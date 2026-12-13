import { createHash } from 'node:crypto';

/**
 * Address to coordinates for bookings and dispatch. Business code knows only Geocoder; the provider is
 * chosen by settings (rule 9).
 *
 * - `testGeocoder` gives every address a stable made-up point within about 15 km of a centre, so the
 *   same address always lands in the same place. For development and staging only: it never claims
 *   an address exists, and production refuses it.
 * - A real provider (Mapbox, Google) is added with routing; nothing else changes.
 */

export interface GeocodeAddress {
  line1: string;
  line2?: string | undefined;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}

export interface GeocodeResult {
  lat: number;
  lng: number;
  /** How sure the provider is the point is the address: exact (a building), street, or area (postal code or town). */
  precision: 'exact' | 'street' | 'area';
}

export interface Geocoder {
  readonly provider: string;
  /** Null when the address cannot be found. Throws only when the provider cannot be reached. */
  geocode(address: GeocodeAddress): Promise<GeocodeResult | null>;
}

const normalise = (a: GeocodeAddress) =>
  [a.line1, a.line2 ?? '', a.city, a.region, a.postalCode, a.country].map((p) => p.trim().toLowerCase().replace(/\s+/g, ' ')).join('|');

export function testGeocoder(o: { center: { lat: number; lng: number }; radiusKm?: number }): Geocoder {
  const radius = o.radiusKm ?? 15;
  return {
    provider: 'test',
    async geocode(address) {
      if (!address.line1.trim() || !address.city.trim()) return null;
      const h = createHash('sha256').update(normalise(address)).digest();
      // Two numbers in [0, 1) from the hash: a distance (square root keeps points even over the disc) and an angle.
      const r = radius * Math.sqrt(h.readUInt32BE(0) / 2 ** 32);
      const theta = 2 * Math.PI * (h.readUInt32BE(4) / 2 ** 32);
      const lat = o.center.lat + (r * Math.cos(theta)) / 111.32;
      const lng = o.center.lng + (r * Math.sin(theta)) / (111.32 * Math.cos((o.center.lat * Math.PI) / 180));
      return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, precision: 'street' };
    },
  };
}

export interface MapsSettings {
  NODE_ENV: string;
  /** Unset means test outside production and off in production. */
  MAPS_PROVIDER?: 'test' | 'off' | undefined;
  /** "lat,lng" the test geocoder spreads points around. */
  MAPS_TEST_CENTER?: string | undefined;
}

export function geocoderFrom(s: MapsSettings): Geocoder | null {
  const provider = s.MAPS_PROVIDER ?? (s.NODE_ENV === 'production' ? 'off' : 'test');
  if (provider === 'off') return null;
  if (s.NODE_ENV === 'production') throw new Error('The test geocoder cannot run in production');
  const [lat, lng] = (s.MAPS_TEST_CENTER ?? '27.9506,-82.4572').split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('MAPS_TEST_CENTER must be "lat,lng"');
  return testGeocoder({ center: { lat: lat!, lng: lng! } });
}
