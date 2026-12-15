import type { CatalogPricing } from '@lugsy/contracts';
import type { Tx } from '@lugsy/core';
import { matchPackages, matchTires, matchWheels, normalizeSize, parseTireSize, type VehicleSpec } from '@lugsy/fitment-engine';
import { catalogUnitPrice } from '@lugsy/quote-engine';

/*
 * The vehicle catalog (ADR 0035): vehicles with what fits them, and the tires and wheels on sale.
 * Global reference data. The workers' sync writes it from a provider (as lugsy_system); companies read
 * it. Matching is the fitment engine's; pricing is each company's catalog rules on the list price.
 */

// Importing ------------------------------------------------------------------------------------

/** What a catalog source hands the sync. The fitment-data adapter implements it; apps wire the two. */
export interface CatalogImportSource {
  code: string;
  name: string;
  kind: 'sample' | 'provider';
  vehicles(): AsyncIterable<ImportVehicle[]>;
  tires(): AsyncIterable<ImportTire[]>;
  wheels(): AsyncIterable<ImportWheel[]>;
}
export interface ImportVehicle {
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
export interface ImportTire {
  ref: string;
  brand: string;
  model: string;
  size: string;
  season: 'all_season' | 'all_weather' | 'summer' | 'winter' | 'all_terrain';
  loadIndex: number | null;
  speedRating: string | null;
  utqg: string | null;
  runFlat: boolean;
  listCents: number;
  currency: string;
  imageUrl: string | null;
}
export interface ImportWheel {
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

/** A provider photo is kept only at an https address; anything else is dropped (the site draws the product instead). */
const secureImage = (url: string | null): string | null => (url && /^https:\/\/[^\s]+$/.test(url) && url.length <= 2000 ? url : null);

export interface SyncResult {
  vehicles: number;
  tires: number;
  wheels: number;
  /** Rows the source no longer sends, switched off (never deleted: quotes and jobs may point at them). */
  retired: number;
}

/**
 * Brings a source's catalog up to date in one transaction: everything it sends is inserted or updated
 * and switched on; everything of that source it no longer sends is switched off. A source that sends no
 * vehicles or no tires is refused rather than allowed to switch the whole catalog off.
 * Runs as the workers' system role.
 */
export async function syncCatalog(tx: Tx, source: CatalogImportSource): Promise<SyncResult> {
  await tx.query(
    `insert into catalog.sources (code, name, kind) values ($1, $2, $3)
     on conflict (code) do update set name = excluded.name, kind = excluded.kind`,
    [source.code, source.name, source.kind],
  );
  const counts = { vehicles: 0, tires: 0, wheels: 0 };

  for await (const page of source.vehicles()) {
    if (page.length === 0) continue;
    const rows = page.map((v) => ({
      ref: v.ref, year: v.year, make: v.make, model: v.model, trim: v.trim, bolt: v.boltPattern, bore: v.centerBoreMm, thread: v.lugThread,
      dmin: v.wheelDiameterMin, dmax: v.wheelDiameterMax, wmin: v.wheelWidthMin, wmax: v.wheelWidthMax, omin: v.offsetMinMm, omax: v.offsetMaxMm,
    }));
    const saved = await tx.query<{ id: string; source_ref: string }>(
      `insert into catalog.vehicles (source, source_ref, year, make, model, trim, bolt_pattern, center_bore_mm, lug_thread,
                                     wheel_diameter_min, wheel_diameter_max, wheel_width_min, wheel_width_max, offset_min_mm, offset_max_mm, active, seen_at)
       select $1, r.ref, r.year, r.make, r.model, r.trim, r.bolt, r.bore, r.thread, r.dmin, r.dmax, r.wmin, r.wmax, r.omin, r.omax, true, now()
         from jsonb_to_recordset($2::jsonb) as r(ref text, year smallint, make text, model text, trim text, bolt text, bore numeric, thread text,
                                                dmin numeric, dmax numeric, wmin numeric, wmax numeric, omin smallint, omax smallint)
       on conflict (source, source_ref) do update set
         year = excluded.year, make = excluded.make, model = excluded.model, trim = excluded.trim, bolt_pattern = excluded.bolt_pattern,
         center_bore_mm = excluded.center_bore_mm, lug_thread = excluded.lug_thread, wheel_diameter_min = excluded.wheel_diameter_min,
         wheel_diameter_max = excluded.wheel_diameter_max, wheel_width_min = excluded.wheel_width_min, wheel_width_max = excluded.wheel_width_max,
         offset_min_mm = excluded.offset_min_mm, offset_max_mm = excluded.offset_max_mm, active = true, seen_at = now()
       returning id, source_ref`,
      [source.code, JSON.stringify(rows)],
    );
    const idOf = new Map(saved.rows.map((r) => [r.source_ref, r.id]));
    const ids = [...idOf.values()];
    await tx.query('delete from catalog.vehicle_sizes where vehicle_id = any($1::uuid[])', [ids]);
    const sizes = page.flatMap((v) =>
      // A size listed twice for the same axle keeps its first entry.
      [...new Map(v.sizes.map((s) => [`${s.position}:${normalizeSize(s.size)}`, s])).values()].map((s) => ({
        vid: idOf.get(v.ref), position: s.position, size: normalizeSize(s.size), oe: s.oe, li: s.loadIndex, sr: s.speedRating,
      })),
    );
    await tx.query(
      `insert into catalog.vehicle_sizes (vehicle_id, position, size, oe, load_index, speed_rating)
       select r.vid, r.position, r.size, r.oe, r.li, r.sr
         from jsonb_to_recordset($1::jsonb) as r(vid uuid, position text, size text, oe boolean, li smallint, sr text)`,
      [JSON.stringify(sizes)],
    );
    counts.vehicles += page.length;
  }

  for await (const page of source.tires()) {
    if (page.length === 0) continue;
    const rows = page.map((t) => {
      const d = parseTireSize(t.size);
      return {
        ref: t.ref, brand: t.brand, model: t.model, size: d?.size ?? normalizeSize(t.size), width: d && !/X/.test(d.size) ? d.sectionMm : null,
        aspect: d && !/X/.test(d.size) ? d.aspect : null, rim: d?.rimIn ?? null, li: t.loadIndex, sr: t.speedRating, season: t.season,
        rf: t.runFlat, utqg: t.utqg, list: t.listCents, cur: t.currency, img: secureImage(t.imageUrl),
      };
    });
    await tx.query(
      `insert into catalog.tire_products (source, source_ref, brand, model, size, width_mm, aspect, rim_in, load_index, speed_rating, season,
                                          is_run_flat, utqg, list_cents, currency, image_url, active, seen_at)
       select $1, r.ref, r.brand, r.model, r.size, r.width, r.aspect, r.rim, r.li, r.sr, r.season, r.rf, r.utqg, r.list, r.cur, r.img, true, now()
         from jsonb_to_recordset($2::jsonb) as r(ref text, brand text, model text, size text, width integer, aspect integer, rim numeric, li integer,
                                                sr text, season text, rf boolean, utqg text, list bigint, cur text, img text)
       on conflict (source, source_ref) where source is not null do update set
         brand = excluded.brand, model = excluded.model, size = excluded.size, width_mm = excluded.width_mm, aspect = excluded.aspect,
         rim_in = excluded.rim_in, load_index = excluded.load_index, speed_rating = excluded.speed_rating, season = excluded.season,
         is_run_flat = excluded.is_run_flat, utqg = excluded.utqg, list_cents = excluded.list_cents, currency = excluded.currency,
         image_url = excluded.image_url, active = true, seen_at = now()`,
      [source.code, JSON.stringify(rows)],
    );
    counts.tires += page.length;
  }

  for await (const page of source.wheels()) {
    if (page.length === 0) continue;
    const rows = page.map((w) => ({
      ref: w.ref, brand: w.brand, model: w.model, finish: w.finish, dia: w.diameterIn, width: w.widthIn, pats: w.boltPatterns, off: w.offsetMm,
      bore: w.centerBoreMm, load: w.loadRatingKg, list: w.listCents, cur: w.currency, img: secureImage(w.imageUrl),
    }));
    await tx.query(
      `insert into catalog.wheel_products (source, source_ref, brand, model, finish, diameter_in, width_in, bolt_patterns, offset_mm, center_bore_mm,
                                           load_rating_kg, list_cents, currency, image_url, active, seen_at)
       select $1, r.ref, r.brand, r.model, r.finish, r.dia, r.width, array(select jsonb_array_elements_text(r.pats)), r.off, r.bore, r.load, r.list, r.cur, r.img, true, now()
         from jsonb_to_recordset($2::jsonb) as r(ref text, brand text, model text, finish text, dia numeric, width numeric, pats jsonb, off smallint,
                                                bore numeric, load integer, list bigint, cur text, img text)
       on conflict (source, source_ref) do update set
         brand = excluded.brand, model = excluded.model, finish = excluded.finish, diameter_in = excluded.diameter_in, width_in = excluded.width_in,
         bolt_patterns = excluded.bolt_patterns, offset_mm = excluded.offset_mm, center_bore_mm = excluded.center_bore_mm,
         load_rating_kg = excluded.load_rating_kg, list_cents = excluded.list_cents, currency = excluded.currency, image_url = excluded.image_url,
         active = true, seen_at = now()`,
      [source.code, JSON.stringify(rows)],
    );
    counts.wheels += page.length;
  }

  if (counts.vehicles === 0 || counts.tires === 0) throw new Error(`catalog source ${source.code} sent no ${counts.vehicles === 0 ? 'vehicles' : 'tires'}; nothing was changed`);

  // Everything of this source not seen in this transaction is gone from the source: switch it off.
  let retired = 0;
  for (const table of ['catalog.vehicles', 'catalog.tire_products', 'catalog.wheel_products']) {
    const r = await tx.query(`update ${table} set active = false where source = $1 and active and seen_at < now() returning 1`, [source.code]);
    retired += r.rows.length;
  }
  await tx.query('update catalog.sources set synced_at = now() where code = $1', [source.code]);
  return { ...counts, retired };
}

/**
 * Whether a source is due a sync (never synced, or not in the last `hours`), taking a transaction lock
 * so two workers never sync at once. False when another worker holds it or the source is fresh.
 */
export async function catalogSyncDue(tx: Tx, code: string, hours: number): Promise<boolean> {
  const lock = await tx.query<{ ok: boolean }>("select pg_try_advisory_xact_lock(hashtext('lugsy.catalog.sync')) as ok");
  if (!lock.rows[0]?.ok) return false;
  const { rows } = await tx.query<{ due: boolean }>(
    `select coalesce((select synced_at < now() - make_interval(hours => $2) from catalog.sources where code = $1 and synced_at is not null), true) as due`,
    [code, hours],
  );
  return rows[0]?.due ?? true;
}

// Reading --------------------------------------------------------------------------------------

/** The catalog companies read: a provider's when one has synced, else the sample. Null when none has. */
export async function catalogSourceInUse(tx: Tx): Promise<{ code: string; kind: 'sample' | 'provider' } | null> {
  const { rows } = await tx.query<{ code: string; kind: 'sample' | 'provider' }>(
    `select code, kind from catalog.sources where synced_at is not null order by (kind = 'provider') desc, synced_at desc limit 1`,
  );
  return rows[0] ?? null;
}

export type VehicleChoices = {
  level: 'year' | 'make' | 'model' | 'trim';
  options: Array<{ value: string; label: string; vehicleId?: string }>;
};

/** One level of the vehicle picker: years (newest first), then makes, models and trims, alphabetically. */
export async function vehicleChoices(tx: Tx, source: string, q: { year?: number | undefined; make?: string | undefined; model?: string | undefined }): Promise<VehicleChoices> {
  if (q.year === undefined) {
    const { rows } = await tx.query<{ year: number }>('select distinct year from catalog.vehicles where source = $1 and active order by year desc', [source]);
    return { level: 'year', options: rows.map((r) => ({ value: String(r.year), label: String(r.year) })) };
  }
  if (q.make === undefined) {
    const { rows } = await tx.query<{ make: string }>('select distinct make from catalog.vehicles where source = $1 and active and year = $2 order by make', [source, q.year]);
    return { level: 'make', options: rows.map((r) => ({ value: r.make, label: r.make })) };
  }
  if (q.model === undefined) {
    const { rows } = await tx.query<{ model: string }>(
      'select distinct model from catalog.vehicles where source = $1 and active and year = $2 and make = $3 order by model',
      [source, q.year, q.make],
    );
    return { level: 'model', options: rows.map((r) => ({ value: r.model, label: r.model })) };
  }
  const { rows } = await tx.query<{ id: string; trim: string }>(
    'select id, trim from catalog.vehicles where source = $1 and active and year = $2 and make = $3 and model = $4 order by trim, id',
    [source, q.year, q.make, q.model],
  );
  return { level: 'trim', options: rows.map((r) => ({ value: r.trim, label: r.trim, vehicleId: r.id })) };
}

export interface CatalogVehicleRecord extends VehicleSpec {
  id: string;
  source: string;
  sourceRef: string;
  sample: boolean;
  year: number;
  make: string;
  model: string;
  trim: string;
  staggered: boolean;
}

/** A catalog vehicle with its sizes, if it is in the catalog and switched on. */
export async function catalogVehicle(tx: Tx, vehicleId: string): Promise<CatalogVehicleRecord | null> {
  const v = (
    await tx.query<{
      id: string; source: string; source_ref: string; kind: string; year: number; make: string; model: string; trim: string; bolt_pattern: string;
      center_bore_mm: string; wheel_diameter_min: string | null; wheel_diameter_max: string | null; wheel_width_min: string | null;
      wheel_width_max: string | null; offset_min_mm: number | null; offset_max_mm: number | null;
    }>(
      `select v.id, v.source, v.source_ref, s.kind, v.year, v.make, v.model, v.trim, v.bolt_pattern, v.center_bore_mm, v.wheel_diameter_min,
              v.wheel_diameter_max, v.wheel_width_min, v.wheel_width_max, v.offset_min_mm, v.offset_max_mm
         from catalog.vehicles v join catalog.sources s on s.code = v.source
        where v.id = $1 and v.active`,
      [vehicleId],
    )
  ).rows[0];
  if (!v) return null;
  const sizes = (
    await tx.query<{ position: 'both' | 'front' | 'rear'; size: string; oe: boolean; load_index: number | null }>(
      `select position, size, oe, load_index from catalog.vehicle_sizes where vehicle_id = $1 order by oe desc, position, size`,
      [vehicleId],
    )
  ).rows;
  const num = (x: string | null) => (x === null ? null : Number(x));
  return {
    id: v.id, source: v.source, sourceRef: v.source_ref, sample: v.kind === 'sample', year: v.year, make: v.make, model: v.model, trim: v.trim,
    boltPattern: v.bolt_pattern, centerBoreMm: Number(v.center_bore_mm), wheelDiameterMin: num(v.wheel_diameter_min), wheelDiameterMax: num(v.wheel_diameter_max),
    wheelWidthMin: num(v.wheel_width_min), wheelWidthMax: num(v.wheel_width_max), offsetMinMm: v.offset_min_mm, offsetMaxMm: v.offset_max_mm,
    sizes: sizes.map((s) => ({ position: s.position, size: s.size, oe: s.oe, loadIndex: s.load_index })),
    staggered: sizes.some((s) => s.position !== 'both'),
  };
}

export interface CatalogTireRecord {
  id: string;
  brand: string;
  model: string;
  size: string;
  season: 'all_season' | 'all_weather' | 'summer' | 'winter' | 'all_terrain';
  loadIndex: number | null;
  speedRating: string | null;
  utqg: string | null;
  imageUrl: string | null;
  listCents: number;
  currency: string;
}
export interface CatalogWheelRecord {
  id: string;
  brand: string;
  model: string;
  finish: string;
  diameterIn: number;
  widthIn: number;
  boltPatterns: string[];
  offsetMm: number;
  centerBoreMm: number;
  imageUrl: string | null;
  listCents: number;
  currency: string;
}

type TireRow = { id: string; brand: string; model: string; size: string; season: CatalogTireRecord['season']; load_index: number | null; speed_rating: string | null; utqg: string | null; image_url: string | null; list_cents: string; currency: string };
const TIRE_COLUMNS = 'id, brand, model, size, season, load_index, speed_rating, utqg, image_url, list_cents, currency';
const toTire = (r: TireRow): CatalogTireRecord => ({
  id: r.id, brand: r.brand, model: r.model, size: r.size, season: r.season, loadIndex: r.load_index, speedRating: r.speed_rating, utqg: r.utqg,
  imageUrl: r.image_url, listCents: Number(r.list_cents), currency: r.currency.trim(),
});

/** A catalog tire on sale (switched on, with a list price), or null. */
export async function catalogTire(tx: Tx, productId: string): Promise<(CatalogTireRecord & { source: string }) | null> {
  const { rows } = await tx.query<TireRow & { source: string }>(
    `select ${TIRE_COLUMNS}, source from catalog.tire_products where id = $1 and active and list_cents is not null and source is not null`,
    [productId],
  );
  return rows[0] ? { ...toTire(rows[0]), source: rows[0].source } : null;
}

export interface VehicleMatches {
  sizes: Array<{ position: 'both' | 'front' | 'rear'; size: string; oe: boolean; tires: CatalogTireRecord[] }>;
  wheels: Array<{ wheel: CatalogWheelRecord; hubRings: boolean }>;
  packages: Array<{ wheel: CatalogWheelRecord; hubRings: boolean; size: string; diameterChange: number; tires: CatalogTireRecord[] }>;
}

/**
 * Everything in the vehicle's own catalog source that fits it, by the fitment engine. Wheels and
 * packages only when asked for. Each list is in the engine's order; the caller prices and sorts.
 */
export async function vehicleMatches(tx: Tx, vehicle: CatalogVehicleRecord, opts: { wheels: boolean }): Promise<VehicleMatches> {
  const sizeList = [...new Set(vehicle.sizes.map((s) => normalizeSize(s.size)))];
  const tireRows = (
    await tx.query<TireRow>(
      `select ${TIRE_COLUMNS} from catalog.tire_products where source = $1 and active and list_cents is not null and size = any($2::text[])`,
      [vehicle.source, sizeList],
    )
  ).rows.map(toTire);
  const byId = new Map(tireRows.map((t) => [t.id, t]));
  const sizes = matchTires(vehicle, tireRows).map((m) => ({ position: m.position, size: m.size, oe: m.oe, tires: m.tireIds.map((id) => byId.get(id)!) }));
  if (!opts.wheels || vehicle.staggered) return { sizes, wheels: [], packages: [] };

  const wheelRows = (
    await tx.query<{
      id: string; brand: string; model: string; finish: string; diameter_in: string; width_in: string; bolt_patterns: string[]; offset_mm: number;
      center_bore_mm: string; image_url: string | null; list_cents: string; currency: string;
    }>(
      `select id, brand, model, finish, diameter_in, width_in, bolt_patterns, offset_mm, center_bore_mm, image_url, list_cents, currency
         from catalog.wheel_products where source = $1 and active and $2 = any(bolt_patterns)`,
      [vehicle.source, vehicle.boltPattern],
    )
  ).rows.map(
    (r): CatalogWheelRecord => ({
      id: r.id, brand: r.brand, model: r.model, finish: r.finish, diameterIn: Number(r.diameter_in), widthIn: Number(r.width_in), boltPatterns: r.bolt_patterns,
      offsetMm: r.offset_mm, centerBoreMm: Number(r.center_bore_mm), imageUrl: r.image_url, listCents: Number(r.list_cents), currency: r.currency.trim(),
    }),
  );
  const wheelById = new Map(wheelRows.map((w) => [w.id, w]));
  const wheels = matchWheels(vehicle, wheelRows).map((m) => ({ wheel: wheelById.get(m.wheelId)!, hubRings: m.hubRings }));
  const rims = [...new Set(wheels.map((w) => w.wheel.diameterIn))];
  const rimTires = rims.length
    ? (
        await tx.query<TireRow>(
          `select ${TIRE_COLUMNS} from catalog.tire_products where source = $1 and active and list_cents is not null and rim_in = any($2::numeric[])`,
          [vehicle.source, rims],
        )
      ).rows.map(toTire)
    : [];
  const rimById = new Map(rimTires.map((t) => [t.id, t]));
  const packages = matchPackages(vehicle, wheelRows, rimTires).map((p) => ({
    wheel: wheelById.get(p.wheelId)!,
    hubRings: p.hubRings,
    size: p.size,
    diameterChange: p.diameterChange,
    tires: p.tireIds.map((id) => rimById.get(id)!),
  }));
  return { sizes, wheels, packages };
}

/** A catalog product's selling price under the company's catalog rules. */
export const catalogSellPrice = (listCents: number, pricing: CatalogPricing, kind: 'tire' | 'wheel'): number =>
  catalogUnitPrice(listCents, kind === 'tire' ? pricing.tireMarkupBp : pricing.wheelMarkupBp, pricing.rounding);

/** Whether a brand is one the company features. Case does not matter. */
export const isFeatured = (brand: string, pricing: CatalogPricing): boolean => pricing.featuredBrands.some((b) => b.toLowerCase() === brand.toLowerCase());

