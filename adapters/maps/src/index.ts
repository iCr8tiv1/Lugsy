import { createHash } from 'node:crypto';

/**
 * Address to coordinates for bookings and dispatch. Business code knows only Geocoder; the provider is
 * chosen by settings (rule 9).
 *
 * - `testGeocoder` gives every address a stable made-up point within about 15 km of a centre, so the
 *   same address always lands in the same place. For development and staging only: it never claims
 *   an address exists, and production refuses it.
 * - `geocodioGeocoder` asks Geocodio (ADR 0030): US addresses, and its terms let us keep the points
 *   we store on customer locations. Matches only at town, county or state level count as not found:
 *   a technician needs a street.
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
  /** Null when the address cannot be found. Throws GeocoderUnavailable when the provider cannot answer. */
  geocode(address: GeocodeAddress): Promise<GeocodeResult | null>;
}

/** The provider could not answer (down, rate limited, or our key refused). Not the customer's fault. */
export class GeocoderUnavailable extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
    this.name = 'GeocoderUnavailable';
  }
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

type Fetch = (input: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

const COUNTRY: Record<string, string> = { US: 'USA', CA: 'Canada', MX: 'Mexico' };
const EXACT = new Set(['rooftop', 'point']);
const STREET = new Set(['range_interpolation', 'nearest_rooftop_match', 'intersection', 'street_center']);

export function geocodioGeocoder(o: { apiKey: string; fetch?: Fetch; baseUrl?: string; timeoutMs?: number; minAccuracy?: number }): Geocoder {
  const doFetch: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const base = o.baseUrl ?? 'https://api.geocod.io/v2.2';
  const minAccuracy = o.minAccuracy ?? 0.8;
  return {
    provider: 'geocodio',
    async geocode(a) {
      if (!a.line1.trim() || (!a.postalCode.trim() && !(a.city.trim() && a.region.trim()))) return null;
      const q = new URLSearchParams({ street: a.line1.trim(), city: a.city.trim(), state_province: a.region.trim(), postal_code: a.postalCode.trim(), country: COUNTRY[a.country.toUpperCase()] ?? a.country, limit: '1' });
      if (a.line2?.trim()) q.set('street2', a.line2.trim());
      let res: Awaited<ReturnType<Fetch>>;
      try {
        // The key goes in a header, so it never appears in a logged URL.
        res = await doFetch(`${base}/geocode?${q}`, { headers: { authorization: `Bearer ${o.apiKey}`, accept: 'application/json' }, signal: AbortSignal.timeout(o.timeoutMs ?? 5000) });
      } catch (e) {
        throw new GeocoderUnavailable(`geocodio unreachable: ${e instanceof Error ? e.message : String(e)}`, null);
      }
      if (res.status === 422) return null; // an address it cannot read
      if (res.status !== 200) throw new GeocoderUnavailable(`geocodio answered ${res.status}`, res.status);
      const body = (await res.json()) as { results?: Array<{ location?: { lat?: number; lng?: number }; accuracy?: number; accuracy_type?: string }> };
      const best = body.results?.[0];
      const lat = best?.location?.lat;
      const lng = best?.location?.lng;
      const type = best?.accuracy_type ?? '';
      if (typeof lat !== 'number' || typeof lng !== 'number' || !(EXACT.has(type) || STREET.has(type)) || (best?.accuracy ?? 0) < minAccuracy) return null;
      return { lat, lng, precision: EXACT.has(type) ? 'exact' : 'street' };
    },
  };
}

export interface MapsSettings {
  NODE_ENV: string;
  /** Unset means test outside production and off in production. */
  MAPS_PROVIDER?: 'test' | 'off' | 'geocodio' | undefined;
  GEOCODIO_API_KEY?: string | undefined;
  /** "lat,lng" the test geocoder spreads points around. */
  MAPS_TEST_CENTER?: string | undefined;
}

export function geocoderFrom(s: MapsSettings): Geocoder | null {
  const provider = s.MAPS_PROVIDER ?? (s.NODE_ENV === 'production' ? 'off' : 'test');
  if (provider === 'off') return null;
  if (provider === 'geocodio') {
    if (!s.GEOCODIO_API_KEY) throw new Error('MAPS_PROVIDER=geocodio needs GEOCODIO_API_KEY');
    return geocodioGeocoder({ apiKey: s.GEOCODIO_API_KEY });
  }
  if (s.NODE_ENV === 'production') throw new Error('The test geocoder cannot run in production');
  const [lat, lng] = (s.MAPS_TEST_CENTER ?? '27.9506,-82.4572').split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('MAPS_TEST_CENTER must be "lat,lng"');
  return testGeocoder({ center: { lat: lat!, lng: lng! } });
}
