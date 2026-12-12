import { describe, expect, it } from 'vitest';
import { cellToParent, getResolution, isValidCell } from 'h3-js';
import { cellsFor, prefixRange, searchWords } from '../src/public';

describe('H3 cells', () => {
  it('puts a point in a resolution 9 cell and its resolution 7 parent', () => {
    const { h3r9, h3r7 } = cellsFor(42.3601, -71.0589); // Boston
    expect(isValidCell(h3r9) && getResolution(h3r9)).toBe(9);
    expect(getResolution(h3r7)).toBe(7);
    expect(cellToParent(h3r9, 7)).toBe(h3r7);
  });
});

describe('search words', () => {
  it('turns a phone-looking search into one digits word', () => {
    expect(searchWords('(617) 555-0142')).toEqual(['6175550142']);
    expect(searchWords('+1 617')).toEqual(['1617']);
  });
  it('lower-cases words, keeps emails whole, drops punctuation and one-letter words', () => {
    expect(searchWords("Siobhan O'Brien a")).toEqual(['siobhan', 'obrien']);
    expect(searchWords('Sob.Keller@')).toEqual(['sob.keller@']);
    expect(searchWords('%%%')).toEqual([]);
  });
  it('limits a search to four words', () => {
    expect(searchWords('aa bb cc dd ee')).toHaveLength(4);
  });
});

describe('prefix ranges', () => {
  it('bounds every term that starts with the word', () => {
    expect(prefixRange('jo')).toEqual(['jo', 'jp']);
    const [lo, hi] = prefixRange('maría');
    for (const t of ['maría', 'maríab', 'maría@x']) expect(t >= lo && t < hi).toBe(true);
    expect('marib' < hi && 'marib' >= lo).toBe(false);
  });
});
