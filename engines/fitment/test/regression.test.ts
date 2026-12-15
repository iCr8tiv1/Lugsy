import { describe, expect, it } from 'vitest';
import { checkWheel, matchPackages, matchTires, matchWheels, parseTireSize, tireSuitsRim, type VehicleSpec } from '../src/index';
import data from './regression-cases.json';

/*
 * The fitment regression set (ADR 0035). Every case states what fits and why everything else does not.
 * A change to the engine keeps every case green, or the case changes in the same commit with a reason.
 */
describe('fitment engine regression set', () => {
  for (const c of data.cases) {
    const vehicle = c.vehicle as VehicleSpec;
    it(`${c.name}: tires by size`, () => {
      expect(matchTires(vehicle, data.tires)).toEqual(c.expected.tires);
    });
    it(`${c.name}: each wheel fits or says why not`, () => {
      for (const [wheelId, expected] of Object.entries(c.expected.wheelChecks)) {
        const wheel = data.wheels.find((w) => w.id === wheelId)!;
        expect(checkWheel(vehicle, wheel), wheelId).toEqual(expected);
      }
    });
    it(`${c.name}: packages`, () => {
      expect(matchPackages(vehicle, data.wheels, data.tires)).toEqual(c.expected.packages);
    });
  }

  it('is deterministic whatever order the catalog arrives in', () => {
    const vehicle = data.cases[0]!.vehicle as VehicleSpec;
    const reversed = { wheels: [...data.wheels].reverse(), tires: [...data.tires].reverse() };
    expect(matchPackages(vehicle, reversed.wheels, reversed.tires)).toEqual(matchPackages(vehicle, data.wheels, data.tires));
    expect(matchTires(vehicle, reversed.tires)).toEqual(matchTires(vehicle, data.tires));
    expect(matchWheels(vehicle, reversed.wheels)).toEqual(matchWheels(vehicle, data.wheels));
  });
});

describe('tire sizes', () => {
  it('reads metric, light-truck and flotation sizes, and P and ZR forms', () => {
    expect(parseTireSize('p225/65zr17')).toMatchObject({ size: '225/65R17', sectionMm: 225, aspect: 65, rimIn: 17, lightTruck: false });
    expect(parseTireSize('LT285/70R17')).toMatchObject({ size: 'LT285/70R17', lightTruck: true });
    const flot = parseTireSize('33x12.50R17LT');
    expect(flot).toMatchObject({ size: '33X12.50R17LT', rimIn: 17, lightTruck: true });
    expect(flot!.diameterMm).toBeCloseTo(838.2, 1);
    expect(parseTireSize('225/65 17')).toBeNull();
  });

  it('computes overall diameter in millimetres', () => {
    expect(parseTireSize('235/45R18')!.diameterMm).toBeCloseTo(668.7, 1);
  });

  it('suits a rim 70–90% as wide as the tire section', () => {
    const t = parseTireSize('235/45R18')!; // 9.25 inches: rims 6.5–8.3
    expect([6, 6.5, 8, 8.5].map((w) => tireSuitsRim(t, w))).toEqual([false, true, true, false]);
  });
});
