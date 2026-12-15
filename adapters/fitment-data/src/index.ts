/**
 * The fitment and catalog adapter (ADR 0011, 0035). Business code sees one interface: vehicles with
 * their tire sizes and wheel specs, and the tires and wheels on sale, each with a list price. A
 * provider streams them in pages; the workers' catalog sync stores them in LUGSY's own reference
 * tables, which every company reads.
 *
 * Providers today:
 * - `sample`: a small built-in catalog (common US vehicles, real tires and wheels with their published
 *   specs, researched prices). For development and staging, and labelled as a sample everywhere it shows.
 * - `none`: no catalog. The default in production until a provider is signed up.
 * A paid provider (Tirelibrary, Wheel-Size.com, DriveRightData, …) is a new file here behind the same
 * interface; its terms decide whether it may be stored (see ADR 0035 before adding one).
 */
import { SAMPLE_TIRES, SAMPLE_VEHICLES, SAMPLE_WHEELS } from './sample';

export type { CatalogTire, CatalogVehicle, CatalogWheel, FitmentCatalogSource, Season } from './types';
import type { FitmentCatalogSource } from './types';

async function* pages<T>(items: readonly T[], size = 200): AsyncIterable<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

export const sampleCatalog: FitmentCatalogSource = {
  code: 'sample',
  name: 'LUGSY sample catalog',
  kind: 'sample',
  vehicles: () => pages(SAMPLE_VEHICLES),
  tires: () => pages(SAMPLE_TIRES),
  wheels: () => pages(SAMPLE_WHEELS),
};

export interface FitmentConfig {
  /** `sample` or `none`. Unset: `sample` outside production, `none` in production. */
  FITMENT_PROVIDER?: string | undefined;
  NODE_ENV?: string | undefined;
}

/** The configured catalog source, or null for none. Production never runs on the sample by accident. */
export function fitmentCatalogFrom(config: FitmentConfig): FitmentCatalogSource | null {
  const production = config.NODE_ENV === 'production';
  const choice = (config.FITMENT_PROVIDER ?? (production ? 'none' : 'sample')).trim().toLowerCase();
  if (choice === 'none') return null;
  if (choice === 'sample') {
    if (production) throw new Error('FITMENT_PROVIDER=sample is for development and staging; production needs a real provider or none');
    return sampleCatalog;
  }
  throw new Error(`FITMENT_PROVIDER must be sample or none, not ${choice}`);
}

export { SAMPLE_TIRES, SAMPLE_VEHICLES, SAMPLE_WHEELS };
