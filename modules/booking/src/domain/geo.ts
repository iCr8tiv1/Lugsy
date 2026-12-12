import { cellToParent, latLngToCell } from 'h3-js';

/** H3 resolution 9 (~0.1 km²): the grid dispatch and zone pricing work on (ADR 0009). */
export const DISPATCH_RESOLUTION = 9;
/** H3 resolution 7 (~5 km²): coarse enough to share in events and demand maps without pinpointing a home. */
export const DEMAND_RESOLUTION = 7;

export function cellsFor(lat: number, lng: number): { h3r9: string; h3r7: string } {
  const h3r9 = latLngToCell(lat, lng, DISPATCH_RESOLUTION);
  return { h3r9, h3r7: cellToParent(h3r9, DEMAND_RESOLUTION) };
}

/** Escapes LIKE wildcards so a search for "50%" means the characters, not a pattern. */
export const likeContains = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
