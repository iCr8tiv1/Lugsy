import { describe, expect, it } from 'vitest';
import { geocoderFrom, testGeocoder } from '../src/index';

const address = { line1: '4120 W Bay Vista Ave', city: 'Tampa', region: 'FL', postalCode: '33611', country: 'US' };

describe('the test geocoder', () => {
  const g = testGeocoder({ center: { lat: 27.95, lng: -82.46 } });
  it('puts the same address in the same place, however it is typed', async () => {
    const a = await g.geocode(address);
    expect(await g.geocode({ ...address, line1: '  4120 w bay vista AVE ' })).toEqual(a);
    expect(await g.geocode({ ...address, line1: '4122 W Bay Vista Ave' })).not.toEqual(a);
  });
  it('stays within the radius of the centre', async () => {
    for (let i = 0; i < 200; i += 1) {
      const p = (await g.geocode({ ...address, line1: `${i} Main St` }))!;
      const km = Math.hypot((p.lat - 27.95) * 111.32, (p.lng + 82.46) * 111.32 * Math.cos((27.95 * Math.PI) / 180));
      expect(km).toBeLessThanOrEqual(15.01);
    }
  });
  it('finds nothing without a street and town, and can be switched off', async () => {
    expect(await g.geocode({ ...address, line1: ' ' })).toBeNull();
    expect(geocoderFrom({ NODE_ENV: 'staging', MAPS_PROVIDER: 'off' })).toBeNull();
    expect(geocoderFrom({ NODE_ENV: 'production' })).toBeNull();
    expect(geocoderFrom({ NODE_ENV: 'staging' })?.provider).toBe('test');
    expect(() => geocoderFrom({ NODE_ENV: 'production', MAPS_PROVIDER: 'test' })).toThrow(/production/);
    expect(() => geocoderFrom({ NODE_ENV: 'staging', MAPS_TEST_CENTER: 'tampa' })).toThrow(/lat,lng/);
  });
});
