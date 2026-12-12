import { describe, expect, it } from 'vitest';
import { cellToParent, getResolution, isValidCell } from 'h3-js';
import { cellsFor } from '../src/public';
import { likeContains } from '../src/domain/geo';

describe('H3 cells', () => {
  it('puts a point in a resolution 9 cell and its resolution 7 parent', () => {
    const { h3r9, h3r7 } = cellsFor(42.3601, -71.0589); // Boston
    expect(isValidCell(h3r9) && getResolution(h3r9)).toBe(9);
    expect(getResolution(h3r7)).toBe(7);
    expect(cellToParent(h3r9, 7)).toBe(h3r7);
  });
  it('gives neighbours a block apart the same coarse cell more often than not', () => {
    expect(cellsFor(42.3601, -71.0589).h3r7).toBe(cellsFor(42.3605, -71.0592).h3r7);
  });
});

describe('search terms', () => {
  it('escapes LIKE wildcards', () => {
    expect(likeContains('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });
});
