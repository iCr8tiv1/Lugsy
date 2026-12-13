import { describe, expect, it } from 'vitest';
import { GeocoderUnavailable, geocoderFrom, geocodioGeocoder } from '../src/index';

const address = { line1: '1109 N Highland St', line2: 'Apt 4', city: 'Arlington', region: 'VA', postalCode: '22201', country: 'US' };
const reply = (status: number, body: unknown = {}) => async () => ({ status, json: async () => body });
const result = (accuracy_type: string, accuracy = 1) => ({ results: [{ location: { lat: 38.886672, lng: -77.094735 }, accuracy, accuracy_type }] });

describe('the Geocodio geocoder', () => {
  it('asks with the address parts and the key in a header, never in the URL', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const g = geocodioGeocoder({
      apiKey: 'key-123',
      fetch: async (url, init) => (seen.push({ url, headers: init?.headers ?? {} }), { status: 200, json: async () => result('rooftop') }),
    });
    expect(await g.geocode(address)).toEqual({ lat: 38.886672, lng: -77.094735, precision: 'exact' });
    const url = new URL(seen[0]!.url);
    expect(url.origin + url.pathname).toBe('https://api.geocod.io/v2.2/geocode');
    expect(Object.fromEntries(url.searchParams)).toEqual({ street: '1109 N Highland St', street2: 'Apt 4', city: 'Arlington', state_province: 'VA', postal_code: '22201', country: 'USA', limit: '1' });
    expect(seen[0]!.url).not.toContain('key-123');
    expect(seen[0]!.headers.authorization).toBe('Bearer key-123');
  });

  it('places street-level matches, and treats town-level or doubtful matches as not found', async () => {
    const g = (body: unknown) => geocodioGeocoder({ apiKey: 'k', fetch: reply(200, body) });
    expect(await g(result('range_interpolation')).geocode(address)).toMatchObject({ precision: 'street' });
    expect(await g(result('street_center', 0.9)).geocode(address)).toMatchObject({ precision: 'street' });
    expect(await g(result('place')).geocode(address)).toBeNull();
    expect(await g(result('state')).geocode(address)).toBeNull();
    expect(await g(result('rooftop', 0.6)).geocode(address)).toBeNull();
    expect(await g({ results: [] }).geocode(address)).toBeNull();
    expect(await geocodioGeocoder({ apiKey: 'k', fetch: reply(422) }).geocode(address)).toBeNull();
  });

  it('does not spend a lookup on an address without a street, or a town and state or ZIP', async () => {
    let calls = 0;
    const g = geocodioGeocoder({ apiKey: 'k', fetch: async () => ((calls += 1), { status: 200, json: async () => result('rooftop') }) });
    expect(await g.geocode({ ...address, line1: ' ' })).toBeNull();
    expect(await g.geocode({ ...address, postalCode: '', region: '' })).toBeNull();
    expect(calls).toBe(0);
    expect(await g.geocode({ ...address, city: '', region: '' })).not.toBeNull(); // street and ZIP is enough
  });

  it('reports the provider being down, refusing our key or rate limiting as unavailable', async () => {
    for (const status of [403, 429, 500]) {
      await expect(geocodioGeocoder({ apiKey: 'k', fetch: reply(status) }).geocode(address)).rejects.toBeInstanceOf(GeocoderUnavailable);
    }
    const offline = geocodioGeocoder({ apiKey: 'k', fetch: async () => Promise.reject(new Error('ECONNRESET')) });
    await expect(offline.geocode(address)).rejects.toMatchObject({ name: 'GeocoderUnavailable', status: null });
  });

  it('is chosen by settings, and needs its key', () => {
    expect(geocoderFrom({ NODE_ENV: 'production', MAPS_PROVIDER: 'geocodio', GEOCODIO_API_KEY: 'k' })?.provider).toBe('geocodio');
    expect(() => geocoderFrom({ NODE_ENV: 'production', MAPS_PROVIDER: 'geocodio' })).toThrow(/GEOCODIO_API_KEY/);
  });
});
