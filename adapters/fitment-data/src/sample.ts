/*
 * The sample catalog (ADR 0035). Vehicles are common US models with their factory bolt pattern, center
 * bore and tire sizes. Tires are real tire lines; wheels are from two made-up brands (Northline,
 * Ridgeway) so no real wheel's specs are guessed at. Every price is a sample price. The booking site
 * says so whenever this catalog is in use. Replace with a provider before taking real orders.
 */
import type { CatalogTire, CatalogVehicle, CatalogWheel, Season } from './types';

type Size = CatalogVehicle['sizes'][number];
const oe = (size: string, loadIndex: number | null, speedRating: string | null, position: Size['position'] = 'both'): Size => ({ position, size, oe: true, loadIndex, speedRating });
const opt = (size: string, loadIndex: number | null, speedRating: string | null): Size => ({ position: 'both', size, oe: false, loadIndex, speedRating });

interface ModelDef {
  make: string;
  model: string;
  years: [number, number];
  boltPattern: string;
  centerBoreMm: number;
  lugThread: string;
  wheels: { diameter: [number, number]; width: [number, number]; offset: [number, number] } | null;
  trims: Array<{ trim: string; sizes: Size[] }>;
}

const MODELS: ModelDef[] = [
  {
    make: 'Toyota', model: 'Camry', years: [2018, 2024], boltPattern: '5x114.3', centerBoreMm: 60.1, lugThread: 'M12x1.5',
    wheels: { diameter: [16, 19], width: [6.5, 8.5], offset: [35, 50] },
    trims: [
      { trim: 'LE', sizes: [oe('205/65R16', 94, 'H'), opt('215/55R17', 94, 'V')] },
      { trim: 'XLE', sizes: [oe('215/55R17', 94, 'V')] },
      { trim: 'SE', sizes: [oe('235/45R18', 94, 'V'), opt('235/40R19', 92, 'V')] },
      { trim: 'XSE', sizes: [oe('235/40R19', 92, 'V'), opt('235/45R18', 94, 'V')] },
    ],
  },
  {
    make: 'Toyota', model: 'RAV4', years: [2019, 2024], boltPattern: '5x114.3', centerBoreMm: 60.1, lugThread: 'M12x1.5',
    wheels: { diameter: [17, 19], width: [7, 8.5], offset: [35, 45] },
    trims: [
      { trim: 'LE', sizes: [oe('225/65R17', 102, 'H')] },
      { trim: 'XLE', sizes: [oe('225/65R17', 102, 'H'), opt('225/60R18', 100, 'H')] },
      { trim: 'XLE Premium', sizes: [oe('225/60R18', 100, 'H')] },
      { trim: 'Limited', sizes: [oe('235/55R19', 101, 'V')] },
    ],
  },
  {
    make: 'Honda', model: 'Civic', years: [2022, 2024], boltPattern: '5x114.3', centerBoreMm: 64.1, lugThread: 'M12x1.5',
    wheels: { diameter: [16, 19], width: [6.5, 8.5], offset: [40, 55] },
    trims: [
      { trim: 'LX', sizes: [oe('215/55R16', 93, 'H')] },
      { trim: 'EX', sizes: [oe('215/50R17', 91, 'H')] },
      { trim: 'Sport', sizes: [oe('235/40R18', 95, 'Y')] },
      { trim: 'Touring', sizes: [oe('235/40R18', 95, 'Y')] },
    ],
  },
  {
    make: 'Honda', model: 'CR-V', years: [2023, 2024], boltPattern: '5x114.3', centerBoreMm: 64.1, lugThread: 'M14x1.5',
    wheels: { diameter: [18, 19], width: [7, 8.5], offset: [40, 55] },
    trims: [
      { trim: 'EX', sizes: [oe('235/60R18', 103, 'H')] },
      { trim: 'Sport Touring', sizes: [oe('235/55R19', 101, 'V')] },
    ],
  },
  {
    make: 'Ford', model: 'F-150', years: [2021, 2024], boltPattern: '6x135', centerBoreMm: 87.1, lugThread: 'M14x2.0',
    wheels: { diameter: [17, 22], width: [7.5, 9.5], offset: [18, 44] },
    trims: [
      { trim: 'XL', sizes: [oe('245/70R17', 108, 'T'), opt('265/70R17', 113, 'T')] },
      { trim: 'XLT', sizes: [oe('265/70R17', 113, 'T'), opt('275/65R18', 116, 'T')] },
      { trim: 'Lariat', sizes: [oe('275/60R20', 115, 'T'), opt('275/65R18', 116, 'T')] },
      { trim: 'Platinum', sizes: [oe('275/50R22', 111, 'H')] },
    ],
  },
  {
    make: 'Chevrolet', model: 'Silverado 1500', years: [2019, 2024], boltPattern: '6x139.7', centerBoreMm: 78.1, lugThread: 'M14x1.5',
    wheels: { diameter: [17, 22], width: [8, 9.5], offset: [0, 31] },
    trims: [
      { trim: 'WT', sizes: [oe('255/70R17', 110, 'T')] },
      { trim: 'LT', sizes: [oe('265/65R18', 114, 'T')] },
      { trim: 'LTZ', sizes: [oe('275/60R20', 115, 'S')] },
      { trim: 'High Country', sizes: [oe('275/50R22', 111, 'H')] },
    ],
  },
  {
    make: 'Tesla', model: 'Model 3', years: [2021, 2023], boltPattern: '5x114.3', centerBoreMm: 64.1, lugThread: 'M14x1.5',
    wheels: { diameter: [18, 20], width: [8.5, 9], offset: [35, 40] },
    trims: [
      { trim: 'Standard Range Plus', sizes: [oe('235/45R18', 98, 'W')] },
      { trim: 'Long Range', sizes: [oe('235/40R19', 96, 'W'), opt('235/45R18', 98, 'W')] },
      { trim: 'Performance', sizes: [oe('235/35R20', 92, 'Y')] },
    ],
  },
  {
    make: 'Jeep', model: 'Wrangler', years: [2018, 2024], boltPattern: '5x127', centerBoreMm: 71.5, lugThread: 'M14x1.5',
    wheels: { diameter: [17, 20], width: [7.5, 9], offset: [-12, 44] },
    trims: [
      { trim: 'Sport', sizes: [oe('245/75R17', 112, 'T')] },
      { trim: 'Sahara', sizes: [oe('255/70R18', 113, 'T')] },
      { trim: 'Rubicon', sizes: [oe('LT285/70R17', 116, 'Q')] },
    ],
  },
  {
    make: 'Nissan', model: 'Rogue', years: [2021, 2024], boltPattern: '5x114.3', centerBoreMm: 66.1, lugThread: 'M12x1.25',
    wheels: { diameter: [17, 19], width: [7, 8], offset: [40, 50] },
    trims: [
      { trim: 'S', sizes: [oe('225/65R17', 102, 'H')] },
      { trim: 'SV', sizes: [oe('235/60R18', 103, 'H')] },
      { trim: 'Platinum', sizes: [oe('235/55R19', 101, 'V')] },
    ],
  },
  {
    make: 'Hyundai', model: 'Tucson', years: [2022, 2024], boltPattern: '5x114.3', centerBoreMm: 67.1, lugThread: 'M12x1.5',
    wheels: { diameter: [17, 19], width: [7, 8], offset: [45, 55] },
    trims: [
      { trim: 'SE', sizes: [oe('235/65R17', 104, 'H')] },
      { trim: 'SEL', sizes: [oe('235/60R18', 103, 'H')] },
      { trim: 'Limited', sizes: [oe('235/55R19', 101, 'V')] },
    ],
  },
  {
    // Staggered: different front and rear sizes. Tires are sold by axle; wheels and packages are not offered (v1).
    make: 'Ford', model: 'Mustang', years: [2018, 2023], boltPattern: '5x114.3', centerBoreMm: 70.5, lugThread: 'M14x1.5',
    wheels: null,
    trims: [
      { trim: 'EcoBoost', sizes: [oe('235/55R17', 99, 'H')] },
      { trim: 'GT Performance Pack', sizes: [oe('255/40R19', 100, 'Y', 'front'), oe('275/40R19', 101, 'Y', 'rear')] },
    ],
  },
];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const SAMPLE_VEHICLES: CatalogVehicle[] = MODELS.flatMap((m) => {
  const out: CatalogVehicle[] = [];
  for (let year = m.years[0]; year <= m.years[1]; year += 1) {
    for (const t of m.trims) {
      out.push({
        ref: `${year}-${slug(m.make)}-${slug(m.model)}-${slug(t.trim)}`,
        year,
        make: m.make,
        model: m.model,
        trim: t.trim,
        boltPattern: m.boltPattern,
        centerBoreMm: m.centerBoreMm,
        lugThread: m.lugThread,
        wheelDiameterMin: m.wheels?.diameter[0] ?? null,
        wheelDiameterMax: m.wheels?.diameter[1] ?? null,
        wheelWidthMin: m.wheels?.width[0] ?? null,
        wheelWidthMax: m.wheels?.width[1] ?? null,
        offsetMinMm: m.wheels?.offset[0] ?? null,
        offsetMaxMm: m.wheels?.offset[1] ?? null,
        sizes: t.sizes,
      });
    }
  }
  return out;
});

// Tires ---------------------------------------------------------------------------------------

interface Line {
  brand: string;
  model: string;
  season: Season;
  speed: string;
  utqg: string | null;
  /** Sample list price for a 17-inch size, in cents; other diameters scale from it. */
  base: number;
  sizes: string[];
}

const TOURING_SIZES = ['205/65R16', '215/55R16', '215/50R17', '215/55R17', '225/65R17', '235/65R17', '235/55R17', '225/60R18', '235/60R18', '235/55R19'];
const PERFORMANCE_SIZES = ['235/45R18', '235/40R18', '235/40R19', '245/40R19', '235/35R20', '245/35R20', '255/35R20', '255/40R19', '275/40R19', '245/40R18', '255/35R19'];
const LT_SIZES = ['LT285/70R17', 'LT275/70R18', 'LT285/70R18'];
const TRUCK_SIZES = ['245/70R17', '255/70R17', '265/70R17', '245/75R17', '265/65R18', '275/65R18', '255/70R18', '275/60R20', '275/55R20', '275/50R22', '285/45R22'];

const LINES: Line[] = [
  { brand: 'Michelin', model: 'Defender2', season: 'all_season', speed: 'H', utqg: '820 A B', base: 18900, sizes: TOURING_SIZES },
  { brand: 'Goodyear', model: 'Assurance WeatherReady', season: 'all_weather', speed: 'V', utqg: '700 A B', base: 17400, sizes: TOURING_SIZES },
  { brand: 'Continental', model: 'TrueContact Tour', season: 'all_season', speed: 'H', utqg: '800 A A', base: 16200, sizes: TOURING_SIZES },
  { brand: 'General', model: 'AltiMAX RT45', season: 'all_season', speed: 'H', utqg: '700 A B', base: 11800, sizes: TOURING_SIZES },
  { brand: 'Michelin', model: 'Pilot Sport All Season 4', season: 'all_season', speed: 'Y', utqg: '500 A A', base: 23400, sizes: PERFORMANCE_SIZES },
  { brand: 'Continental', model: 'ExtremeContact DWS06 Plus', season: 'all_season', speed: 'Y', utqg: '560 A A', base: 19800, sizes: PERFORMANCE_SIZES },
  { brand: 'Firestone', model: 'Firehawk AS V2', season: 'all_season', speed: 'V', utqg: '500 A A', base: 14400, sizes: PERFORMANCE_SIZES },
  { brand: 'Michelin', model: 'Defender LTX M/S2', season: 'all_season', speed: 'T', utqg: '720 A B', base: 24800, sizes: TRUCK_SIZES },
  { brand: 'BFGoodrich', model: 'Trail-Terrain T/A', season: 'all_terrain', speed: 'T', utqg: '600 A B', base: 21900, sizes: TRUCK_SIZES },
  { brand: 'Falken', model: 'Wildpeak A/T4W', season: 'all_terrain', speed: 'T', utqg: '600 A B', base: 18600, sizes: TRUCK_SIZES },
  { brand: 'BFGoodrich', model: 'All-Terrain T/A KO2', season: 'all_terrain', speed: 'R', utqg: null, base: 30400, sizes: LT_SIZES },
  { brand: 'Falken', model: 'Wildpeak A/T4W', season: 'all_terrain', speed: 'S', utqg: null, base: 25600, sizes: LT_SIZES },
  { brand: 'General', model: 'Grabber A/TX', season: 'all_terrain', speed: 'S', utqg: null, base: 23900, sizes: LT_SIZES },
];

/** A plausible load index for a size: wider and taller tires carry more. Sample data only. */
function loadIndexFor(size: string): number {
  const m = /^(LT)?(\d{3})\/(\d{2})R(\d{2})$/.exec(size);
  if (!m) return 100;
  const section = Number(m[2]);
  const aspect = Number(m[3]);
  const rim = Number(m[4]);
  if (m[1]) return 121;
  return Math.min(121, Math.round(52 + section * 0.2 + aspect * 0.08 + (rim - 16) * 0.8 + (section >= 265 ? 6 : 0)));
}

/** Sample list price for a size: the line's 17-inch price, plus 9% per inch of rim, plus 1% per 5 mm over 225. */
function listFor(base: number, size: string): number {
  const m = /(\d{3})\/\d{2}R(\d{2})$/.exec(size);
  const section = m ? Number(m[1]) : 225;
  const rim = m ? Number(m[2]) : 17;
  const factor = 1 + 0.09 * (rim - 17) + Math.max(0, section - 225) * 0.002;
  return Math.round((base * factor) / 100) * 100 - 1; // sample prices end in .99
}

/** The highest factory load index any sample vehicle asks of a size: a sample tire never falls below it. */
const OE_LOAD = new Map<string, number>();
for (const m of MODELS) for (const t of m.trims) for (const s of t.sizes) if (s.loadIndex !== null) OE_LOAD.set(s.size, Math.max(OE_LOAD.get(s.size) ?? 0, s.loadIndex));

export const SAMPLE_TIRES: CatalogTire[] = LINES.flatMap((l) =>
  l.sizes.map((size) => ({
    ref: `${slug(l.brand)}-${slug(l.model)}-${slug(size)}`,
    brand: l.brand,
    model: l.model,
    size,
    season: l.season,
    loadIndex: Math.max(loadIndexFor(size), OE_LOAD.get(size) ?? 0),
    speedRating: l.speed,
    utqg: l.utqg,
    runFlat: false,
    listCents: listFor(l.base, size),
    currency: 'USD',
    imageUrl: null,
  })),
);

// Wheels ---------------------------------------------------------------------------------------

type W = Omit<CatalogWheel, 'ref' | 'currency' | 'imageUrl' | 'loadRatingKg'> & { loadRatingKg?: number };
const wheel = (w: W): CatalogWheel => ({
  ref: `${slug(w.brand)}-${slug(w.model)}-${w.diameterIn}x${w.widthIn}-${w.boltPatterns.map(slug).join('-')}-${w.offsetMm >= 0 ? 'p' : 'm'}${Math.abs(w.offsetMm)}`,
  currency: 'USD',
  imageUrl: null,
  loadRatingKg: w.loadRatingKg ?? null,
  ...w,
});

export const SAMPLE_WHEELS: CatalogWheel[] = [
  // Cars and crossovers, 5x114.3. A 73.1 mm bore fits most hubs with a ring.
  wheel({ brand: 'Northline', model: 'Apex', finish: 'Gloss black', diameterIn: 17, widthIn: 7.5, boltPatterns: ['5x114.3'], offsetMm: 40, centerBoreMm: 73.1, listCents: 18999, loadRatingKg: 690 }),
  wheel({ brand: 'Northline', model: 'Apex', finish: 'Gloss black', diameterIn: 18, widthIn: 8, boltPatterns: ['5x114.3'], offsetMm: 40, centerBoreMm: 73.1, listCents: 21999, loadRatingKg: 690 }),
  wheel({ brand: 'Northline', model: 'Apex', finish: 'Gloss black', diameterIn: 19, widthIn: 8.5, boltPatterns: ['5x114.3'], offsetMm: 40, centerBoreMm: 73.1, listCents: 25999, loadRatingKg: 690 }),
  wheel({ brand: 'Northline', model: 'Vista', finish: 'Machined silver', diameterIn: 17, widthIn: 7, boltPatterns: ['5x114.3'], offsetMm: 45, centerBoreMm: 67.1, listCents: 16999, loadRatingKg: 650 }),
  wheel({ brand: 'Northline', model: 'Vista', finish: 'Machined silver', diameterIn: 18, widthIn: 8, boltPatterns: ['5x114.3'], offsetMm: 45, centerBoreMm: 67.1, listCents: 19999, loadRatingKg: 650 }),
  wheel({ brand: 'Northline', model: 'Vista', finish: 'Machined silver', diameterIn: 19, widthIn: 8, boltPatterns: ['5x114.3'], offsetMm: 45, centerBoreMm: 67.1, listCents: 23999, loadRatingKg: 650 }),
  wheel({ brand: 'Northline', model: 'Halo', finish: 'Satin graphite', diameterIn: 20, widthIn: 9, boltPatterns: ['5x114.3'], offsetMm: 35, centerBoreMm: 73.1, listCents: 31999, loadRatingKg: 690 }),
  // Trucks.
  wheel({ brand: 'Ridgeway', model: 'Summit', finish: 'Bronze', diameterIn: 18, widthIn: 9, boltPatterns: ['6x135'], offsetMm: 18, centerBoreMm: 87.1, listCents: 27999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Summit', finish: 'Bronze', diameterIn: 20, widthIn: 9, boltPatterns: ['6x135'], offsetMm: 18, centerBoreMm: 87.1, listCents: 31999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Summit', finish: 'Bronze', diameterIn: 22, widthIn: 9.5, boltPatterns: ['6x135'], offsetMm: 25, centerBoreMm: 87.1, listCents: 38999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Summit', finish: 'Gloss black', diameterIn: 20, widthIn: 9, boltPatterns: ['6x139.7'], offsetMm: 24, centerBoreMm: 78.1, listCents: 31999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Summit', finish: 'Gloss black', diameterIn: 22, widthIn: 9.5, boltPatterns: ['6x139.7'], offsetMm: 28, centerBoreMm: 78.1, listCents: 38999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Trail', finish: 'Matte black', diameterIn: 17, widthIn: 8.5, boltPatterns: ['6x135'], offsetMm: 25, centerBoreMm: 87.1, listCents: 22999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Trail', finish: 'Matte black', diameterIn: 18, widthIn: 9, boltPatterns: ['6x139.7'], offsetMm: 18, centerBoreMm: 106.1, listCents: 25999, loadRatingKg: 1134 }),
  wheel({ brand: 'Ridgeway', model: 'Trail', finish: 'Matte black', diameterIn: 17, widthIn: 8.5, boltPatterns: ['5x127'], offsetMm: -6, centerBoreMm: 71.6, listCents: 22999, loadRatingKg: 1043 }),
  wheel({ brand: 'Ridgeway', model: 'Trail', finish: 'Matte black', diameterIn: 18, widthIn: 9, boltPatterns: ['5x127'], offsetMm: 0, centerBoreMm: 71.6, listCents: 25999, loadRatingKg: 1043 }),
];
