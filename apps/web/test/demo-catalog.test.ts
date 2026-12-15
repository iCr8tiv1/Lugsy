import { describe, expect, it } from 'vitest';
import { SAMPLE_TIRES } from '@lugsy/fitment-data-adapter';
import { DEMO_TIRES } from '../src/booking/demo-catalog';

/*
 * The demo shows real tires copied from the sample catalog. If this fails after a catalog change, copy the
 * changed rows into src/booking/demo-catalog.ts: same brand, model, size, season, load, speed, UTQG and price.
 */
describe("the booking demo's tires", () => {
  it('are rows of the sample catalog, unchanged', () => {
    for (const [brand, model, size, season, loadIndex, speedRating, utqg, listCents] of DEMO_TIRES) {
      const t = SAMPLE_TIRES.find((x) => x.brand === brand && x.model === model && x.size === size);
      expect(t, `${brand} ${model} ${size}`).toBeDefined();
      expect({ season, loadIndex, speedRating, utqg, listCents }, `${brand} ${model} ${size}`).toEqual({ season: t!.season, loadIndex: t!.loadIndex, speedRating: t!.speedRating, utqg: t!.utqg, listCents: t!.listCents });
    }
  });

  it('offer at least three tires in every size they cover', () => {
    const bySize = new Map<string, number>();
    for (const row of DEMO_TIRES) bySize.set(row[2], (bySize.get(row[2]) ?? 0) + 1);
    for (const [size, n] of bySize) expect(n, size).toBeGreaterThanOrEqual(3);
  });
});
