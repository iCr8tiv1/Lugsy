/**
 * Fitment engine v1: which tires, wheels and wheel-and-tire packages fit a vehicle (ADR 0035).
 * Pure and deterministic: the vehicle's specs and the candidate products come in, the matches and the
 * reason for every refusal come out. No database, network, clock or randomness.
 */
export const ENGINE_VERSION = 'fitment-engine@1.0.0';

/** How far a package's overall tire diameter may stray from the factory tire's: ±3%. */
export const DIAMETER_TOLERANCE = 0.03;
/**
 * The rim widths a tire may be mounted on, as a share of its section width: 70% to 90%. The industry
 * tables differ slightly by tire; this band sits inside them for passenger and light-truck sizes.
 */
export const RIM_TO_SECTION_MIN = 0.7;
export const RIM_TO_SECTION_MAX = 0.9;

// Tire sizes ------------------------------------------------------------------------------------

export interface TireDimensions {
  /** The size as stored: upper case, no P prefix, ZR read as R. */
  size: string;
  sectionMm: number;
  /** Section height as a share of width (65 for 225/65R17). Flotation sizes compute it from the height. */
  aspect: number;
  rimIn: number;
  lightTruck: boolean;
  /** Overall (unloaded) diameter in millimetres. */
  diameterMm: number;
}

const MM_PER_IN = 25.4;

/** Upper case, no P prefix, ZR read as R: the form every size is stored and compared in. */
export const normalizeSize = (size: string): string => size.trim().toUpperCase().replace(/^P(?=\d)/, '').replace(/ZR/, 'R');

/** Reads a metric (225/65R17, LT285/70R17) or flotation (33x12.50R17LT) size. Null when it is neither. */
export function parseTireSize(raw: string): TireDimensions | null {
  const size = normalizeSize(raw);
  const metric = /^(LT)?(\d{3})\/(\d{2})R(\d{2})$/.exec(size);
  if (metric) {
    const sectionMm = Number(metric[2]);
    const aspect = Number(metric[3]);
    const rimIn = Number(metric[4]);
    return { size, sectionMm, aspect, rimIn, lightTruck: metric[1] === 'LT', diameterMm: rimIn * MM_PER_IN + (2 * sectionMm * aspect) / 100 };
  }
  const flotation = /^(\d{2})X(\d{1,2}\.\d{2})R(\d{2})(LT)?$/.exec(size);
  if (flotation) {
    const diameterIn = Number(flotation[1]);
    const widthIn = Number(flotation[2]);
    const rimIn = Number(flotation[3]);
    const sectionMm = widthIn * MM_PER_IN;
    const aspect = Math.round((((diameterIn - rimIn) / 2) * MM_PER_IN * 100) / sectionMm);
    return { size, sectionMm, aspect, rimIn, lightTruck: true, diameterMm: diameterIn * MM_PER_IN };
  }
  return null;
}

/** Whether a tire's section width suits a rim width (inches), by the 70–90% band. */
export function tireSuitsRim(tire: TireDimensions, rimWidthIn: number): boolean {
  const sectionIn = tire.sectionMm / MM_PER_IN;
  return rimWidthIn >= sectionIn * RIM_TO_SECTION_MIN - 1e-9 && rimWidthIn <= sectionIn * RIM_TO_SECTION_MAX + 1e-9;
}

// Inputs ----------------------------------------------------------------------------------------

export type Position = 'both' | 'front' | 'rear';

export interface VehicleSize {
  position: Position;
  size: string;
  /** True for the factory size, false for a size the maker also allows. */
  oe: boolean;
  loadIndex?: number | null | undefined;
}

export interface VehicleSpec {
  boltPattern: string;
  centerBoreMm: number;
  /** Factory and optional tire sizes. A staggered vehicle lists front and rear sizes. */
  sizes: VehicleSize[];
  /** Wheel diameters (inches) the vehicle takes; null where the data does not say. */
  wheelDiameterMin?: number | null | undefined;
  wheelDiameterMax?: number | null | undefined;
  wheelWidthMin?: number | null | undefined;
  wheelWidthMax?: number | null | undefined;
  offsetMinMm?: number | null | undefined;
  offsetMaxMm?: number | null | undefined;
}

export interface TireCandidate {
  id: string;
  size: string;
  loadIndex?: number | null | undefined;
}

export interface WheelCandidate {
  id: string;
  diameterIn: number;
  widthIn: number;
  /** A wheel may be drilled for more than one pattern. */
  boltPatterns: string[];
  offsetMm: number;
  centerBoreMm: number;
}

// Tires -------------------------------------------------------------------------------------

export interface SizeMatch {
  position: Position;
  size: string;
  oe: boolean;
  tireIds: string[];
}

/**
 * The tires that fit, grouped by the vehicle's sizes: factory sizes first, then optional ones, in the
 * vehicle's own order. A size with no tire in the catalog is still listed, with none.
 */
export function matchTires(vehicle: VehicleSpec, tires: TireCandidate[]): SizeMatch[] {
  const bySize = new Map<string, string[]>();
  for (const t of [...tires].sort((a, b) => a.id.localeCompare(b.id))) {
    const key = normalizeSize(t.size);
    bySize.set(key, [...(bySize.get(key) ?? []), t.id]);
  }
  const seen = new Set<string>();
  const ordered = [...vehicle.sizes.filter((s) => s.oe), ...vehicle.sizes.filter((s) => !s.oe)];
  const out: SizeMatch[] = [];
  for (const s of ordered) {
    const size = normalizeSize(s.size);
    const key = `${s.position}:${size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // A tire below the factory load index is not offered for that size.
    const minLoad = s.loadIndex ?? null;
    const ids = (bySize.get(size) ?? []).filter((id) => {
      if (minLoad === null) return true;
      const t = tires.find((x) => x.id === id);
      return t?.loadIndex == null || t.loadIndex >= minLoad;
    });
    out.push({ position: s.position, size, oe: s.oe, tireIds: ids });
  }
  return out;
}

// Wheels ------------------------------------------------------------------------------------

export type WheelRefusal =
  | 'staggered_vehicle'
  | 'bolt_pattern'
  | 'center_bore_too_small'
  | 'diameter_out_of_range'
  | 'width_out_of_range'
  | 'offset_out_of_range';

export type WheelCheck = { fits: true; hubRings: boolean } | { fits: false; reason: WheelRefusal };

/** The factory size the vehicle is measured against: its first factory size for both axles. */
export function referenceSize(vehicle: VehicleSpec): TireDimensions | null {
  const oe = vehicle.sizes.find((s) => s.oe && s.position === 'both') ?? vehicle.sizes.find((s) => s.oe);
  return oe ? parseTireSize(oe.size) : null;
}

const isStaggered = (v: VehicleSpec) => v.sizes.some((s) => s.position !== 'both');

const normalPattern = (p: string) => p.trim().toLowerCase().replace(/\.0$/, '');

/**
 * Whether a wheel fits the hub and the body. A bore larger than the hub fits with a hub-centric ring;
 * a smaller one never fits. Ranges the data leaves open are not checked. Staggered vehicles need
 * matched front and rear wheels, which v1 does not offer.
 */
export function checkWheel(vehicle: VehicleSpec, wheel: WheelCandidate): WheelCheck {
  if (isStaggered(vehicle)) return { fits: false, reason: 'staggered_vehicle' };
  if (!wheel.boltPatterns.some((p) => normalPattern(p) === normalPattern(vehicle.boltPattern))) return { fits: false, reason: 'bolt_pattern' };
  if (wheel.centerBoreMm + 1e-9 < vehicle.centerBoreMm) return { fits: false, reason: 'center_bore_too_small' };
  const inRange = (x: number, lo: number | null | undefined, hi: number | null | undefined) => (lo == null || x >= lo - 1e-9) && (hi == null || x <= hi + 1e-9);
  if (!inRange(wheel.diameterIn, vehicle.wheelDiameterMin, vehicle.wheelDiameterMax)) return { fits: false, reason: 'diameter_out_of_range' };
  if (!inRange(wheel.widthIn, vehicle.wheelWidthMin, vehicle.wheelWidthMax)) return { fits: false, reason: 'width_out_of_range' };
  if (!inRange(wheel.offsetMm, vehicle.offsetMinMm, vehicle.offsetMaxMm)) return { fits: false, reason: 'offset_out_of_range' };
  return { fits: true, hubRings: wheel.centerBoreMm - vehicle.centerBoreMm > 0.05 };
}

export interface WheelMatch {
  wheelId: string;
  hubRings: boolean;
}

/** Every wheel that fits, sorted by diameter then id. */
export function matchWheels(vehicle: VehicleSpec, wheels: WheelCandidate[]): WheelMatch[] {
  return [...wheels]
    .sort((a, b) => a.diameterIn - b.diameterIn || a.id.localeCompare(b.id))
    .flatMap((w) => {
      const c = checkWheel(vehicle, w);
      return c.fits ? [{ wheelId: w.id, hubRings: c.hubRings }] : [];
    });
}

// Packages ------------------------------------------------------------------------------------

export interface PackageMatch {
  wheelId: string;
  hubRings: boolean;
  /** The tire size for this wheel: on its diameter, suited to its width, closest to the factory diameter. */
  size: string;
  /** How far that size's diameter is from the factory tire's, as a share (0.012 = 1.2%). */
  diameterChange: number;
  tireIds: string[];
}

/**
 * Wheel-and-tire packages: for each wheel that fits, the catalog size on its diameter whose overall
 * diameter is closest to the factory tire's (within ±3%), whose width suits the rim, and whose load
 * index is at least the factory one. Wheels with no such size are left out. Ties go to the size
 * nearest the factory width, then by name.
 */
export function matchPackages(vehicle: VehicleSpec, wheels: WheelCandidate[], tires: TireCandidate[]): PackageMatch[] {
  const ref = referenceSize(vehicle);
  if (!ref) return [];
  const oeLoad = vehicle.sizes.find((s) => s.oe && normalizeSize(s.size) === ref.size)?.loadIndex ?? null;
  const parsed = tires
    .map((t) => ({ t, d: parseTireSize(t.size) }))
    .filter((x): x is { t: TireCandidate; d: TireDimensions } => x.d !== null && x.d.lightTruck === ref.lightTruck)
    .filter((x) => oeLoad === null || x.t.loadIndex == null || x.t.loadIndex >= oeLoad);

  const out: PackageMatch[] = [];
  for (const w of matchWheels(vehicle, wheels)) {
    const wheel = wheels.find((x) => x.id === w.wheelId)!;
    const candidates = parsed.filter((x) => x.d.rimIn === wheel.diameterIn && tireSuitsRim(x.d, wheel.widthIn));
    const sizes = [...new Set(candidates.map((x) => x.d.size))]
      .map((size) => {
        const d = candidates.find((x) => x.d.size === size)!.d;
        return { size, change: (d.diameterMm - ref.diameterMm) / ref.diameterMm, widthGap: Math.abs(d.sectionMm - ref.sectionMm) };
      })
      .filter((s) => Math.abs(s.change) <= DIAMETER_TOLERANCE + 1e-12)
      .sort((a, b) => Math.abs(a.change) - Math.abs(b.change) || a.widthGap - b.widthGap || a.size.localeCompare(b.size));
    const best = sizes[0];
    if (!best) continue;
    out.push({
      wheelId: wheel.id,
      hubRings: w.hubRings,
      size: best.size,
      diameterChange: Math.round(best.change * 10000) / 10000,
      tireIds: candidates.filter((x) => x.d.size === best.size).map((x) => x.t.id).sort(),
    });
  }
  return out;
}
