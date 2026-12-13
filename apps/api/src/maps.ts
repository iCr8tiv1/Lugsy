import { GeocoderUnavailable, type GeocodeAddress, type Geocoder } from '@lugsy/maps-adapter';
import { ApiError } from './errors';

/*
 * Address lookup for the API's routes (ADR 0030): the provider being down becomes a 503 the caller can
 * retry, and an address it cannot place becomes a 422.
 */

export const mapsUnavailable = () => new ApiError(503, 'maps.unavailable', 'Address lookup is not available right now', 'Try again in a few minutes.');
export const addressNotFound = () => new ApiError(422, 'address.not_found', 'We could not find that address', 'Check the street and town.');

/** The provider's answer for an address, or null when it cannot place it. */
export async function lookUp(geocoder: Geocoder, address: GeocodeAddress) {
  try {
    return await geocoder.geocode(address);
  } catch (e) {
    if (e instanceof GeocoderUnavailable) {
      console.error(`[maps] ${geocoder.provider} unavailable: ${e.message}`);
      throw mapsUnavailable();
    }
    throw e;
  }
}

/** A map point for an address, refusing when lookup is off or the address cannot be placed. */
export async function pointFor(geocoder: Geocoder | null | undefined, address: GeocodeAddress): Promise<{ lat: number; lng: number }> {
  if (!geocoder) throw mapsUnavailable();
  const p = await lookUp(geocoder, address);
  if (!p) throw addressNotFound();
  return { lat: p.lat, lng: p.lng };
}
