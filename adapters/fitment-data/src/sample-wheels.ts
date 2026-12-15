/*
 * Wheels in the sample catalog (ADR 0035): real wheels with their makers' part numbers, sizes, offsets,
 * center bores and load ratings, as listed by US wheel retailers in Dec 2026.
 *
 * Sources: Element Wheels fitment catalogs (Enkei RPF1 Silver and Matte Black, Konig Hypergram Matte Gray,
 * Fuel Rebel D679 Matte Black); Summit Racing, Les Schwab, Vivid Racing and NTW for the Fuel Rebel's load
 * ratings, bores and part numbers. Prices are the retailer's price for that part, except the Fuel Rebel
 * 17x9 +1 and 18x9 +20, priced like the same size at another offset (Element Wheels prices a size the same
 * across offsets). They are sample prices: a provider's feed replaces them.
 */
import type { CatalogWheel } from './types';

const KG_PER_LB = 0.45359237;

type W = Omit<CatalogWheel, 'currency' | 'imageUrl' | 'loadRatingKg'> & { loadRatingLbs: number };
const wheel = ({ loadRatingLbs, ...w }: W): CatalogWheel => ({ ...w, loadRatingKg: Math.round(loadRatingLbs * KG_PER_LB), currency: 'USD', imageUrl: null });

const rpf1 = (ref: string, finish: string, diameterIn: number, widthIn: number, offsetMm: number, listCents: number, loadRatingLbs = 1521) =>
  wheel({ ref, brand: 'Enkei', model: 'RPF1', finish, diameterIn, widthIn, boltPatterns: ['5x114.3'], offsetMm, centerBoreMm: 73, listCents, loadRatingLbs });
const hypergram = (ref: string, diameterIn: number, widthIn: number, offsetMm: number, listCents: number, loadRatingLbs = 1521) =>
  wheel({ ref, brand: 'Konig', model: 'Hypergram', finish: 'Matte gray', diameterIn, widthIn, boltPatterns: ['5x114.3'], offsetMm, centerBoreMm: 73.1, listCents, loadRatingLbs });
const rebel = (ref: string, diameterIn: number, boltPattern: string, offsetMm: number, centerBoreMm: number, listCents: number, loadRatingLbs = 2300) =>
  wheel({ ref, brand: 'Fuel Off-Road', model: 'Rebel D679', finish: 'Matte black', diameterIn, widthIn: 9, boltPatterns: [boltPattern], offsetMm, centerBoreMm, listCents, loadRatingLbs });

export const SAMPLE_WHEELS: CatalogWheel[] = [
  // Cars and crossovers, 5x114.3. Their 73 mm bores fit narrower hubs with a hub ring.
  rpf1('3797706545SP', 'Silver', 17, 7, 45, 27990),
  rpf1('3797806545SP', 'Silver', 17, 8, 45, 29610),
  rpf1('3797806535SP', 'Silver', 17, 8, 35, 29610),
  rpf1('3798756548SP', 'Silver', 18, 7.5, 48, 34110, 1512),
  rpf1('3798806535SP', 'Silver', 18, 8, 35, 35730),
  rpf1('3798856540SP', 'Silver', 18, 8.5, 40, 37260),
  rpf1('3797806545BK', 'Matte black', 17, 8, 45, 32310),
  hypergram('HG8751445G', 17, 8, 45, 27590),
  hypergram('HG8851445G', 18, 8.5, 45, 33200),
  hypergram('HG8851435G', 18, 8.5, 35, 33200),
  hypergram('HG8951438G', 19, 8.5, 38, 37840, 1543),
  // Ford trucks, 6x135.
  rebel('D67918908957', 18, '6x135', 20, 87.1, 33400),
  rebel('D67920908957', 20, '6x135', 20, 87.1, 39900),
  // GM trucks, 6x139.7. The 106.1 mm bore takes a hub ring on a 78.1 mm hub.
  rebel('D67917908450', 17, '6x139.7', 1, 106.1, 29900),
  rebel('D67918908457', 18, '6x139.7', 20, 106.1, 33400),
  rebel('D67920908457', 20, '6x139.7', 20, 106.1, 39900),
  // Jeep, 5x127.
  rebel('D67917907545', 17, '5x127', -12, 71.5, 29900, 2500),
  rebel('D67920907550', 20, '5x127', 1, 71.5, 39900, 2500),
];
