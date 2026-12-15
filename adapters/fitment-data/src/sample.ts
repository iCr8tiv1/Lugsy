/*
 * The sample catalog (ADR 0035). Vehicles are common US models with their factory bolt pattern, center
 * bore and tire sizes. Tires (sample-tires.ts) and wheels (sample-wheels.ts) are real products with their
 * published sizes and specs, researched from US retailers; their sources are listed in those files.
 * Prices are retailers' prices where one was published and estimates otherwise. The booking site labels
 * this catalog as a sample whenever it is in use. Replace it with a provider before taking real orders.
 */
import type { CatalogVehicle } from './types';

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

export { SAMPLE_TIRES } from './sample-tires';
export { SAMPLE_WHEELS } from './sample-wheels';
