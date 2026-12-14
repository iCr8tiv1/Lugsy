import { describe, expect, it } from 'vitest';
import { matchPackages, matchTires, matchWheels, parseTireSize, type VehicleSpec } from '@lugsy/fitment-engine';
import { SAMPLE_TIRES, SAMPLE_VEHICLES, SAMPLE_WHEELS, fitmentCatalogFrom, sampleCatalog } from '../src/index';

const spec = (v: (typeof SAMPLE_VEHICLES)[number]): VehicleSpec => ({ ...v, sizes: v.sizes });
const tires = SAMPLE_TIRES.map((t) => ({ id: t.ref, size: t.size, loadIndex: t.loadIndex }));
const wheels = SAMPLE_WHEELS.map((w) => ({ id: w.ref, ...w }));

describe('the sample catalog', () => {
  it('has unique refs and only sizes, patterns and prices the system can read', () => {
    for (const list of [SAMPLE_VEHICLES, SAMPLE_TIRES, SAMPLE_WHEELS]) expect(new Set(list.map((x) => x.ref)).size).toBe(list.length);
    for (const t of SAMPLE_TIRES) {
      expect(parseTireSize(t.size), t.ref).not.toBeNull();
      expect(Number.isInteger(t.listCents) && t.listCents > 0, t.ref).toBe(true);
    }
    for (const v of SAMPLE_VEHICLES) for (const s of v.sizes) expect(parseTireSize(s.size), `${v.ref} ${s.size}`).not.toBeNull();
    for (const w of SAMPLE_WHEELS) for (const p of w.boltPatterns) expect(p).toMatch(/^[3-8]x\d{2,3}(\.\d)?$/);
  });

  it('sells at least three tires in every factory size, none below the factory load index', () => {
    for (const v of SAMPLE_VEHICLES) {
      for (const m of matchTires(spec(v), tires).filter((x) => x.oe)) expect(m.tireIds.length, `${v.ref} ${m.size}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('offers wheels and at least one package for every vehicle that is not staggered', () => {
    for (const v of SAMPLE_VEHICLES.filter((x) => x.sizes.every((s) => s.position === 'both'))) {
      expect(matchWheels(spec(v), wheels).length, v.ref).toBeGreaterThan(0);
      expect(matchPackages(spec(v), wheels, tires).length, v.ref).toBeGreaterThan(0);
    }
  });

  it('streams in pages', async () => {
    let n = 0;
    for await (const page of sampleCatalog.vehicles()) n += page.length;
    expect(n).toBe(SAMPLE_VEHICLES.length);
  });
});

describe('choosing the source', () => {
  it('uses the sample outside production and none in production, and never the sample in production', () => {
    expect(fitmentCatalogFrom({})?.code).toBe('sample');
    expect(fitmentCatalogFrom({ NODE_ENV: 'production' })).toBeNull();
    expect(fitmentCatalogFrom({ FITMENT_PROVIDER: 'none' })).toBeNull();
    expect(() => fitmentCatalogFrom({ NODE_ENV: 'production', FITMENT_PROVIDER: 'sample' })).toThrow();
    expect(() => fitmentCatalogFrom({ FITMENT_PROVIDER: 'acme' })).toThrow();
  });
});
