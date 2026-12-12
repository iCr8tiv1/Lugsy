import { describe, expect, it } from 'vitest';
import { largestRim, rimInches, vanHandles } from '../src/domain/fit';

describe('wheel size', () => {
  it('reads the rim diameter from common tire size formats', () => {
    expect(['225/65R17', 'P215/60R16', 'LT265/70R17', '245/40ZR18', '33x12.50R15LT', '8.75R16.5'].map(rimInches)).toEqual([17, 16, 17, 18, 15, 16.5]);
    expect([null, undefined, '', 'unknown'].map(rimInches)).toEqual([null, null, null, null]);
  });
  it('uses the larger of front and rear', () => {
    expect(largestRim('245/40ZR18', '275/35ZR19')).toBe(19);
    expect(largestRim(null, '225/65R17')).toBe(17);
    expect(largestRim(null, null)).toBeNull();
  });
  it('refuses only what it can prove will not fit', () => {
    expect(vanHandles({ maxRimIn: 18 }, 20)).toBe(false);
    expect(vanHandles({ maxRimIn: 20 }, 20)).toBe(true);
    expect(vanHandles({}, 22)).toBe(true);
    expect(vanHandles({ maxRimIn: 17 }, null)).toBe(true);
  });
});
