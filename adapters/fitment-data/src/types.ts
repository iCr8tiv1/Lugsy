/** What a catalog source provides (ADR 0035). */
export type Season = 'all_season' | 'all_weather' | 'summer' | 'winter' | 'all_terrain';

export interface CatalogVehicle {
  /** The provider's stable id for this year, make, model and trim. */
  ref: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  boltPattern: string;
  centerBoreMm: number;
  lugThread: string | null;
  wheelDiameterMin: number | null;
  wheelDiameterMax: number | null;
  wheelWidthMin: number | null;
  wheelWidthMax: number | null;
  offsetMinMm: number | null;
  offsetMaxMm: number | null;
  sizes: Array<{ position: 'both' | 'front' | 'rear'; size: string; oe: boolean; loadIndex: number | null; speedRating: string | null }>;
}

export interface CatalogTire {
  ref: string;
  brand: string;
  model: string;
  size: string;
  season: Season;
  loadIndex: number | null;
  speedRating: string | null;
  utqg: string | null;
  runFlat: boolean;
  listCents: number;
  currency: string;
  imageUrl: string | null;
}

export interface CatalogWheel {
  ref: string;
  brand: string;
  model: string;
  finish: string;
  diameterIn: number;
  widthIn: number;
  boltPatterns: string[];
  offsetMm: number;
  centerBoreMm: number;
  loadRatingKg: number | null;
  listCents: number;
  currency: string;
  imageUrl: string | null;
}

export interface FitmentCatalogSource {
  /** Stored with every row it brings, so two providers never mix and a vehicle keeps its provider's id. */
  code: string;
  name: string;
  /** A sample catalog is labelled as one wherever it shows. */
  kind: 'sample' | 'provider';
  vehicles(): AsyncIterable<CatalogVehicle[]>;
  tires(): AsyncIterable<CatalogTire[]>;
  wheels(): AsyncIterable<CatalogWheel[]>;
}
