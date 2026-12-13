import type { z } from 'zod';
import type { LoadStockRequest } from '@lugsy/contracts';
import { tireProductByUpc, tireProductsByIds } from '@lugsy/catalog';
import { emit, lockFor, type Tx } from '@lugsy/core';
import { jobSupplyFacts } from '@lugsy/jobs';

/*
 * Van stock. Tires are loaded onto a van from a hub (or unloaded back), and leave the van's stock when
 * their job is installed. Each tire that moves is a row in supply.stock_moves (append-only); on-hand
 * stock is derived. Installed tires go to one "installed on vehicles" location per organization.
 */

type Loc = { id: string; kind: string };

export type LoadResult =
  | { ok: true; load: { fromLocationId: string; toLocationId: string; units: number; lines: Array<{ productId: string; description: string; quantity: number; jobId: string | null }> } }
  | { ok: false; reason: 'location_not_found' | 'job_not_found' }
  | { ok: false; reason: 'unknown_barcode'; upc: string }
  | { ok: false; reason: 'unknown_product'; productId: string };

/** Moves tires between two of the organization's hubs and vans, one stock move per line. */
export async function loadStock(tx: Tx, input: z.output<typeof LoadStockRequest>, scannedBy: string | null): Promise<LoadResult> {
  const { rows: locs } = await tx.query<Loc>("select id, kind from supply.stock_locations where id = any($1::uuid[]) and kind in ('hub', 'van')", [[input.fromLocationId, input.toLocationId]]);
  const from = locs.find((l) => l.id === input.fromLocationId);
  const to = locs.find((l) => l.id === input.toLocationId);
  if (!from || !to) return { ok: false, reason: 'location_not_found' };

  const lines: Array<{ productId: string; quantity: number; jobId: string | null }> = [];
  for (const item of input.items) {
    let productId = item.productId;
    if (!productId && item.upc) {
      const product = await tireProductByUpc(tx, item.upc);
      if (!product) return { ok: false, reason: 'unknown_barcode', upc: item.upc };
      productId = product.id;
    }
    if (item.jobId && !(await jobSupplyFacts(tx, item.jobId))) return { ok: false, reason: 'job_not_found' };
    lines.push({ productId: productId!, quantity: item.quantity, jobId: item.jobId ?? null });
  }
  const products = await tireProductsByIds(tx, [...new Set(lines.map((l) => l.productId))]);
  const missing = lines.find((l) => !products.has(l.productId));
  if (missing) return { ok: false, reason: 'unknown_product', productId: missing.productId };

  const reason = to.kind === 'van' ? 'load' : from.kind === 'van' ? 'unload' : 'load';
  for (const l of lines) {
    await tx.query(
      `insert into supply.stock_moves (org_id, tire_product_id, quantity, from_location_id, to_location_id, job_id, reason, scanned_by)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7)`,
      [l.productId, l.quantity, from.id, to.id, l.jobId, reason, scannedBy],
    );
  }
  const units = lines.reduce((n, l) => n + l.quantity, 0);
  await emit(tx, 'supply.stock_loaded', { type: 'stock_location', id: to.id }, { fromLocationId: from.id, toLocationId: to.id, units, lines: lines.length });
  return {
    ok: true,
    load: { fromLocationId: from.id, toLocationId: to.id, units, lines: lines.map((l) => ({ ...l, description: products.get(l.productId)?.description ?? '' })) },
  };
}

async function vanLocation(tx: Tx, vanId: string): Promise<string> {
  await tx.query(
    `insert into supply.stock_locations (org_id, kind, name, van_id) values ((select core.current_org_id()), 'van', 'Van stock', $1)
     on conflict (org_id, van_id) where kind = 'van' do nothing`,
    [vanId],
  );
  return (await tx.query<{ id: string }>("select id from supply.stock_locations where kind = 'van' and van_id = $1", [vanId])).rows[0]!.id;
}

async function installedLocation(tx: Tx): Promise<string> {
  await tx.query(
    `insert into supply.stock_locations (org_id, kind, name) values ((select core.current_org_id()), 'installed', 'Installed on vehicles')
     on conflict (org_id) where kind = 'installed' do nothing`,
  );
  return (await tx.query<{ id: string }>("select id from supply.stock_locations where kind = 'installed'")).rows[0]!.id;
}

export type InstallResult =
  | { ok: true; units: number; fromLocationId: string; untracked: number }
  | { ok: false; reason: 'not_found' | 'not_installed' | 'already_recorded' | 'no_stock_location' | 'no_tracked_tires' };

/**
 * Takes an installed job's tires out of stock: from its van (or, with no van, the default hub) to the
 * installed location. Runs once per job however often it is asked (events arrive at least once).
 * Tire lines without a catalog product cannot be counted and are reported as untracked.
 */
export async function recordInstall(tx: Tx, jobId: string): Promise<InstallResult> {
  await lockFor(tx, 'supply-install', jobId);
  const facts = await jobSupplyFacts(tx, jobId);
  if (!facts) return { ok: false, reason: 'not_found' };
  if (!['installed', 'paid', 'closed'].includes(facts.status)) return { ok: false, reason: 'not_installed' };
  const done = await tx.query("select 1 from supply.stock_moves where job_id = $1 and reason = 'install' limit 1", [jobId]);
  if (done.rows.length > 0) return { ok: false, reason: 'already_recorded' };

  const tracked = facts.tireLines.filter((l) => l.productId !== null && l.quantity > 0);
  if (tracked.length === 0) return { ok: false, reason: 'no_tracked_tires' };
  const from = facts.vanId
    ? await vanLocation(tx, facts.vanId)
    : (await tx.query<{ id: string }>('select id from supply.stock_locations where is_default_hub')).rows[0]?.id;
  if (!from) return { ok: false, reason: 'no_stock_location' };
  const to = await installedLocation(tx);
  let units = 0;
  for (const l of tracked) {
    const quantity = Math.round(l.quantity);
    units += quantity;
    await tx.query(
      `insert into supply.stock_moves (org_id, tire_product_id, quantity, from_location_id, to_location_id, job_id, reason)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, 'install')`,
      [l.productId, quantity, from, to, jobId],
    );
  }
  await emit(tx, 'supply.stock_installed', { type: 'job', id: jobId }, { jobId, fromLocationId: from, units });
  return { ok: true, units, fromLocationId: from, untracked: facts.tireLines.length - tracked.length };
}
