import type { z } from 'zod';
import {
  DistributorSettings,
  type CreateDistributorAccountRequest,
  type CreateStockLocationRequest,
  type DistributorAccount,
  type ListSupplierOrdersQuery,
  type StockLocation,
  type SupplierOrder,
} from '@lugsy/contracts';
import { tireProductByUpc, tireProductsByIds } from '@lugsy/catalog';
import { decodeCursor, emit, encodeCursor, lockFor, organizationProfile, type Tx } from '@lugsy/core';
import { jobSupplyFacts, markTiresOrdered, markTiresReceived, openException, resolveOpenException } from '@lugsy/jobs';
import { DistributorError, deadlines, type Distributors } from '../domain/gateway';

/*
 * Supply: ordering a job's tires from a distributor, with deadlines, and receiving them at the hub.
 * Every tire that arrives is a stock move (append-only); on-hand stock is derived from the moves.
 * A late order opens a tires_late exception on its job; the tires arriving close it.
 */

const iso = (d: Date | null) => (d ? d.toISOString() : null);

// Distributor accounts ------------------------------------------------------

type AccountRow = {
  id: string; distributor_key: string; name: string; account_ref: string; is_default: boolean; is_active: boolean;
  settings: unknown; supplier_location_id: string | null; version: number;
};
const ACCOUNT_COLUMNS = 'id, distributor_key, name, account_ref, is_default, is_active, settings, supplier_location_id, version';
const toAccount = (r: AccountRow): DistributorAccount => ({
  id: r.id,
  distributorKey: r.distributor_key,
  name: r.name,
  accountRef: r.account_ref,
  isDefault: r.is_default,
  active: r.is_active,
  settings: DistributorSettings.parse(r.settings ?? {}),
  version: r.version,
});

export async function listDistributorAccounts(tx: Tx): Promise<DistributorAccount[]> {
  const { rows } = await tx.query<AccountRow>(`select ${ACCOUNT_COLUMNS} from supply.distributor_accounts order by is_default desc, name, id`);
  return rows.map(toAccount);
}

export type CreateAccountResult = { ok: true; account: DistributorAccount } | { ok: false; reason: 'unknown_distributor' | 'duplicate' };

/** Adds a distributor account, with the stock location that stands for the distributor in stock moves. */
export async function createDistributorAccount(tx: Tx, distributors: Distributors, input: z.output<typeof CreateDistributorAccountRequest>): Promise<CreateAccountResult> {
  if (!distributors[input.distributorKey]) return { ok: false, reason: 'unknown_distributor' };
  await lockFor(tx, 'supply-accounts', 'all');
  const location = await tx.query<{ id: string }>(
    "insert into supply.stock_locations (org_id, kind, name) values ((select core.current_org_id()), 'supplier', $1) returning id",
    [input.name.slice(0, 80)],
  );
  if (input.isDefault) await tx.query('update supply.distributor_accounts set is_default = false where is_default');
  try {
    const { rows } = await tx.query<AccountRow>(
      `insert into supply.distributor_accounts (org_id, distributor_key, name, account_ref, secret_ref, settings, is_default, supplier_location_id)
       values ((select core.current_org_id()), $1, $2, $3, 'none', $4::jsonb, $5, $6) returning ${ACCOUNT_COLUMNS}`,
      [input.distributorKey, input.name, input.accountRef, JSON.stringify(input.settings), input.isDefault, location.rows[0]?.id],
    );
    const account = toAccount(rows[0] as AccountRow);
    await emit(tx, 'supply.account_added', { type: 'distributor_account', id: account.id }, { accountId: account.id, distributorKey: account.distributorKey, isDefault: account.isDefault });
    return { ok: true, account };
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return { ok: false, reason: 'duplicate' };
    throw e;
  }
}

// Stock locations ---------------------------------------------------------

type LocationRow = { id: string; kind: StockLocation['kind']; name: string; van_id: string | null; is_default_hub: boolean; version: number };
const LOCATION_COLUMNS = 'id, kind, name, van_id, is_default_hub, version';
const toLocation = (r: LocationRow): StockLocation => ({ id: r.id, kind: r.kind, name: r.name, vanId: r.van_id, isDefaultHub: r.is_default_hub, version: r.version });

/** Hubs and vans (supplier locations are bookkeeping and are not listed). */
export async function listStockLocations(tx: Tx): Promise<StockLocation[]> {
  const { rows } = await tx.query<LocationRow>(`select ${LOCATION_COLUMNS} from supply.stock_locations where kind in ('hub', 'van') order by is_default_hub desc, kind, name, id`);
  return rows.map(toLocation);
}

export type CreateLocationResult = { ok: true; location: StockLocation } | { ok: false; reason: 'van_not_found' | 'van_required' };

export async function createStockLocation(tx: Tx, input: z.output<typeof CreateStockLocationRequest>): Promise<CreateLocationResult> {
  if (input.kind === 'van' && !input.vanId) return { ok: false, reason: 'van_required' };
  await lockFor(tx, 'supply-locations', 'all');
  const isDefaultHub = input.kind === 'hub' && input.isDefaultHub;
  if (isDefaultHub) await tx.query('update supply.stock_locations set is_default_hub = false where is_default_hub');
  try {
    const { rows } = await tx.query<LocationRow>(
      `insert into supply.stock_locations (org_id, kind, name, van_id, is_default_hub) values ((select core.current_org_id()), $1, $2, $3, $4) returning ${LOCATION_COLUMNS}`,
      [input.kind, input.name, input.kind === 'van' ? input.vanId : null, isDefaultHub],
    );
    const location = toLocation(rows[0] as LocationRow);
    await emit(tx, 'supply.location_added', { type: 'stock_location', id: location.id }, { locationId: location.id, kind: location.kind, isDefaultHub });
    return { ok: true, location };
  } catch (e) {
    if ((e as { code?: string }).code === '23503') return { ok: false, reason: 'van_not_found' };
    throw e;
  }
}

// Supplier orders ---------------------------------------------------------

type OrderRow = {
  id: string; job_id: string | null; distributor_account_id: string; status: SupplierOrder['status']; external_ref: string | null;
  deliver_to_location_id: string; promised_at: Date | null; confirm_by: Date | null; receive_by: Date | null; late_at: Date | null;
  total_cents: string; currency: string; version: number; created_at: Date;
};
const ORDER_COLUMNS = `id, job_id, distributor_account_id, status, external_ref, deliver_to_location_id, promised_at, confirm_by, receive_by,
  late_at, total_cents, currency, version, created_at`;
type LineRow = { id: string; supplier_order_id: string; tire_product_id: string; quantity: number; received_quantity: number; unit_cost_cents: string };

async function withLines(tx: Tx, orders: OrderRow[]): Promise<SupplierOrder[]> {
  if (orders.length === 0) return [];
  const lines = await tx.query<LineRow>(
    'select id, supplier_order_id, tire_product_id, quantity, received_quantity, unit_cost_cents from supply.supplier_order_lines where supplier_order_id = any($1::uuid[]) order by created_at, id',
    [orders.map((o) => o.id)],
  );
  const products = await tireProductsByIds(tx, [...new Set(lines.rows.map((l) => l.tire_product_id))]);
  return orders.map((o) => ({
    id: o.id,
    jobId: o.job_id,
    distributorAccountId: o.distributor_account_id,
    status: o.status,
    externalRef: o.external_ref,
    deliverToLocationId: o.deliver_to_location_id,
    promisedAt: iso(o.promised_at),
    confirmBy: iso(o.confirm_by),
    receiveBy: iso(o.receive_by),
    lateAt: iso(o.late_at),
    totalCents: Number(o.total_cents),
    currency: o.currency,
    version: o.version,
    createdAt: o.created_at.toISOString(),
    lines: lines.rows
      .filter((l) => l.supplier_order_id === o.id)
      .map((l) => ({ id: l.id, productId: l.tire_product_id, description: products.get(l.tire_product_id)?.description ?? 'Unknown tire', quantity: l.quantity, receivedQuantity: l.received_quantity, unitCostCents: Number(l.unit_cost_cents) })),
  }));
}

export async function getSupplierOrder(tx: Tx, orderId: string): Promise<SupplierOrder | null> {
  const { rows } = await tx.query<OrderRow>(`select ${ORDER_COLUMNS} from supply.supplier_orders where id = $1`, [orderId]);
  return (await withLines(tx, rows))[0] ?? null;
}

/** Tire orders newest first, a page at a time (ADR 0032). */
export async function listSupplierOrders(
  tx: Tx,
  query: z.output<typeof ListSupplierOrdersQuery>,
): Promise<{ ok: true; items: SupplierOrder[]; nextCursor: string | null } | { ok: false; reason: 'bad_cursor' }> {
  const after = decodeCursor(query.cursor);
  if (query.cursor && !after) return { ok: false, reason: 'bad_cursor' };
  const { rows } = await tx.query<OrderRow>(
    `select ${ORDER_COLUMNS} from supply.supplier_orders
      where ($1::text is null or status = $1) and ($2::boolean is null or (late_at is not null) = $2)
        and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
      order by created_at desc, id desc limit $5`,
    [query.status ?? null, query.late ?? null, after?.[0] ?? null, after?.[1] ?? null, query.limit + 1],
  );
  const page = await withLines(tx, rows.slice(0, query.limit));
  const last = page.at(-1);
  return { ok: true, items: page, nextCursor: rows.length > query.limit && last ? encodeCursor(last.createdAt, last.id) : null };
}

const LIVE = ['draft', 'placed', 'confirmed', 'shipped', 'received'];

export type OrderForJobResult =
  | { ok: true; order: SupplierOrder }
  | { ok: false; reason: 'job_not_found' | 'no_account' | 'no_hub' | 'no_tires' | 'distributor_unavailable' }
  | { ok: false; reason: 'job_not_orderable'; status: string }
  | { ok: false; reason: 'already_ordered'; orderId: string }
  | { ok: false; reason: 'unmatched'; lines: number };

/**
 * Orders a job's tires from the default distributor account, delivered to the default hub, with
 * deadlines counted back from the job's window. Tires the catalog does not know cannot be ordered:
 * they open a tires_unmatched exception for someone to sort out.
 */
export async function orderTiresForJob(tx: Tx, distributors: Distributors, jobId: string): Promise<OrderForJobResult> {
  await lockFor(tx, 'supply-order', jobId);
  const facts = await jobSupplyFacts(tx, jobId);
  if (!facts) return { ok: false, reason: 'job_not_found' };
  const live = await tx.query<{ id: string }>('select id from supply.supplier_orders where job_id = $1 and status = any($2::text[])', [jobId, LIVE]);
  if (live.rows[0]) return { ok: false, reason: 'already_ordered', orderId: live.rows[0].id };
  if (facts.status !== 'booked' && facts.status !== 'tires_ordered') return { ok: false, reason: 'job_not_orderable', status: facts.status };
  if (facts.tireLines.length === 0) return { ok: false, reason: 'no_tires' };

  const account = (await tx.query<AccountRow>(`select ${ACCOUNT_COLUMNS} from supply.distributor_accounts where is_default and is_active`)).rows[0];
  if (!account) return { ok: false, reason: 'no_account' };
  const distributor = distributors[account.distributor_key];
  if (!distributor) return { ok: false, reason: 'distributor_unavailable' };
  const hub = (await tx.query<{ id: string; name: string }>('select id, name from supply.stock_locations where is_default_hub')).rows[0];
  if (!hub) return { ok: false, reason: 'no_hub' };

  const unmatched = facts.tireLines.filter((l) => !l.productId);
  if (unmatched.length > 0) {
    await openException(tx, jobId, 'tires_unmatched', { lines: unmatched.length });
    return { ok: false, reason: 'unmatched', lines: unmatched.length };
  }
  const products = await tireProductsByIds(tx, facts.tireLines.map((l) => l.productId as string));
  const settings = DistributorSettings.parse(account.settings ?? {});
  const now = (await tx.query<{ now: Date }>('select now() as now')).rows[0]?.now.getTime() ?? 0;
  const due = deadlines(Date.parse(facts.windowStart), now, settings);
  const org = await organizationProfile(tx);

  const inserted = await tx.query<{ id: string }>(
    `insert into supply.supplier_orders (org_id, distributor_account_id, status, deliver_to_location_id, currency, job_id, confirm_by, receive_by)
     values ((select core.current_org_id()), $1, 'draft', $2, $3, $4, $5, $6) returning id`,
    [account.id, hub.id, org?.currency ?? 'USD', jobId, new Date(due.confirmBy).toISOString(), new Date(due.receiveBy).toISOString()],
  );
  const orderId = inserted.rows[0]?.id ?? '';
  // One line per catalog tire, with the job's quantities added together.
  const quantities = new Map<string, number>();
  for (const l of facts.tireLines) quantities.set(l.productId as string, (quantities.get(l.productId as string) ?? 0) + l.quantity);
  for (const [productId, quantity] of quantities) {
    await tx.query(
      `insert into supply.supplier_order_lines (org_id, supplier_order_id, tire_product_id, job_id, quantity, unit_cost_cents)
       values ((select core.current_org_id()), $1, $2, $3, $4, 0)`,
      [orderId, productId, jobId, quantity],
    );
  }

  // The idempotency key is the job plus how many orders it has had, this one included: a retry after a failure (this
  // transaction rolls back, so the count is the same) reuses it, and the distributor dedupes.
  const attempt = (await tx.query<{ n: number }>('select count(*)::int as n from supply.supplier_orders where job_id = $1', [jobId])).rows[0]?.n ?? 1;
  let placed: Awaited<ReturnType<typeof distributor.placeOrder>>;
  try {
    placed = await distributor.placeOrder({
    orderId,
    idempotencyKey: `lugsy-job-${jobId}-${attempt}`,
    accountRef: account.account_ref,
    lines: [...quantities].map(([productId, quantity]) => ({ productId, mpn: products.get(productId)?.mpn ?? null, upc: products.get(productId)?.upc ?? null, quantity })),
    deliverTo: { locationId: hub.id, name: hub.name },
    });
  } catch (e) {
    throw new DistributorError(account.distributor_key, e);
  }
  await tx.query("update supply.supplier_orders set status = 'placed', external_ref = $2, placed_at = now() where id = $1", [orderId, placed.externalRef]);
  await markTiresOrdered(tx, jobId);
  await emit(tx, 'supply.order_placed', { type: 'supplier_order', id: orderId }, {
    orderId, jobId, distributorKey: account.distributor_key, status: placed.status, confirmBy: new Date(due.confirmBy).toISOString(), receiveBy: new Date(due.receiveBy).toISOString(),
  });
  if (placed.status === 'confirmed') await recordConfirmation(tx, orderId, { externalRef: placed.externalRef, promisedAt: placed.promisedAt, unitCosts: placed.unitCosts });
  const order = await getSupplierOrder(tx, orderId);
  if (!order) throw new Error('order vanished after insert');
  return { ok: true, order };
}

/**
 * Orders a newly booked job's tires if the default distributor account auto-orders. Returns null when
 * auto-ordering is off or not set up; everything else is orderTiresForJob's answer.
 */
export async function autoOrderTiresForJob(tx: Tx, distributors: Distributors, jobId: string): Promise<OrderForJobResult | null> {
  const account = (await tx.query<AccountRow>(`select ${ACCOUNT_COLUMNS} from supply.distributor_accounts where is_default and is_active`)).rows[0];
  if (!account || !DistributorSettings.parse(account.settings ?? {}).autoOrder) return null;
  return orderTiresForJob(tx, distributors, jobId);
}

async function recordConfirmation(tx: Tx, orderId: string, c: { externalRef: string; promisedAt: string | null; unitCosts: Record<string, number> }): Promise<void> {
  for (const [productId, cents] of Object.entries(c.unitCosts)) {
    await tx.query('update supply.supplier_order_lines set unit_cost_cents = $3 where supplier_order_id = $1 and tire_product_id = $2', [orderId, productId, cents]);
  }
  const { rows } = await tx.query<{ job_id: string | null; total_cents: string; promised_at: Date | null }>(
    `update supply.supplier_orders o set status = 'confirmed', external_ref = $2, promised_at = $3, confirmed_at = now(),
            total_cents = (select coalesce(sum(quantity * unit_cost_cents), 0) from supply.supplier_order_lines l where l.supplier_order_id = o.id)
      where id = $1 returning job_id, total_cents, promised_at`,
    [orderId, c.externalRef, c.promisedAt],
  );
  const r = rows[0];
  await emit(tx, 'supply.order_confirmed', { type: 'supplier_order', id: orderId }, { orderId, jobId: r?.job_id ?? null, promisedAt: iso(r?.promised_at ?? null), totalCents: Number(r?.total_cents ?? 0) });
}

export type ConfirmResult =
  | { ok: true; order: SupplierOrder }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_confirmable'; status: string }
  | { ok: false; reason: 'version_conflict'; currentVersion: number }
  | { ok: false; reason: 'unknown_lines'; productIds: string[] };

/** Records the distributor's confirmation (order number, promised date, costs) for an order staff placed. */
export async function confirmSupplierOrder(
  tx: Tx,
  orderId: string,
  body: { version: number; externalRef: string; promisedAt?: string | undefined; unitCosts: Array<{ productId: string; unitCostCents: number }> },
): Promise<ConfirmResult> {
  const order = (await tx.query<OrderRow>(`select ${ORDER_COLUMNS} from supply.supplier_orders where id = $1 for update`, [orderId])).rows[0];
  if (!order) return { ok: false, reason: 'not_found' };
  if (order.version !== body.version) return { ok: false, reason: 'version_conflict', currentVersion: order.version };
  if (order.status !== 'draft' && order.status !== 'placed') return { ok: false, reason: 'not_confirmable', status: order.status };
  const lines = await tx.query<{ tire_product_id: string }>('select tire_product_id from supply.supplier_order_lines where supplier_order_id = $1', [orderId]);
  const onOrder = new Set(lines.rows.map((l) => l.tire_product_id));
  const unknown = body.unitCosts.map((c) => c.productId).filter((p) => !onOrder.has(p));
  if (unknown.length > 0) return { ok: false, reason: 'unknown_lines', productIds: unknown };
  await recordConfirmation(tx, orderId, { externalRef: body.externalRef, promisedAt: body.promisedAt ?? null, unitCosts: Object.fromEntries(body.unitCosts.map((c) => [c.productId, c.unitCostCents])) });
  const updated = await getSupplierOrder(tx, orderId);
  if (!updated) throw new Error('order vanished');
  return { ok: true, order: updated };
}

export type ReceiveResult =
  | { ok: true; order: SupplierOrder }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_receivable'; status: string }
  | { ok: false; reason: 'unknown_barcode'; upc: string }
  | { ok: false; reason: 'not_on_order'; productId: string }
  | { ok: false; reason: 'too_many'; productId: string; remaining: number };

/**
 * Scans tires in at the hub. Each item becomes a stock move from the distributor to the order's
 * delivery location, tagged to the job. Only what was ordered can be received, never more. When the
 * whole order is in, the job moves to tires_received and any tires_late exception closes.
 */
export async function receiveSupplierOrder(tx: Tx, orderId: string, items: Array<{ productId?: string | undefined; upc?: string | undefined; quantity: number }>, scannedBy: string | null): Promise<ReceiveResult> {
  const order = (await tx.query<OrderRow & { supplier_location_id: string | null }>(
    `select ${ORDER_COLUMNS.split(', ').map((c) => `o.${c.trim()}`).join(', ')}, a.supplier_location_id
       from supply.supplier_orders o join supply.distributor_accounts a on a.id = o.distributor_account_id
      where o.id = $1 for update of o`,
    [orderId],
  )).rows[0];
  if (!order) return { ok: false, reason: 'not_found' };
  if (!['placed', 'confirmed', 'shipped'].includes(order.status)) return { ok: false, reason: 'not_receivable', status: order.status };
  if (!order.supplier_location_id) throw new Error(`distributor account of order ${orderId} has no supplier location`);

  const lines = (await tx.query<LineRow>('select id, supplier_order_id, tire_product_id, quantity, received_quantity, unit_cost_cents from supply.supplier_order_lines where supplier_order_id = $1 for update', [orderId])).rows;
  const remaining = new Map(lines.map((l) => [l.tire_product_id, l.quantity - l.received_quantity]));
  const resolved: Array<{ productId: string; quantity: number }> = [];
  for (const item of items) {
    let productId = item.productId;
    if (!productId && item.upc) {
      const product = await tireProductByUpc(tx, item.upc);
      if (!product) return { ok: false, reason: 'unknown_barcode', upc: item.upc };
      productId = product.id;
    }
    if (!productId || !remaining.has(productId)) return { ok: false, reason: 'not_on_order', productId: productId ?? '' };
    const left = remaining.get(productId) ?? 0;
    if (item.quantity > left) return { ok: false, reason: 'too_many', productId, remaining: left };
    remaining.set(productId, left - item.quantity);
    resolved.push({ productId, quantity: item.quantity });
  }

  for (const r of resolved) {
    await tx.query(
      `insert into supply.stock_moves (org_id, tire_product_id, quantity, from_location_id, to_location_id, job_id, reason, scanned_by)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, 'receive', $6)`,
      [r.productId, r.quantity, order.supplier_location_id, order.deliver_to_location_id, order.job_id, scannedBy],
    );
    await tx.query('update supply.supplier_order_lines set received_quantity = received_quantity + $3 where supplier_order_id = $1 and tire_product_id = $2', [orderId, r.productId, r.quantity]);
  }
  const complete = [...remaining.values()].every((n) => n === 0);
  if (complete) {
    await tx.query("update supply.supplier_orders set status = 'received', received_at = now() where id = $1", [orderId]);
    if (order.job_id) {
      await markTiresReceived(tx, order.job_id);
      await resolveOpenException(tx, order.job_id, 'tires_late');
    }
  } else {
    await tx.query('update supply.supplier_orders set version = version where id = $1', [orderId]); // bumps the version so clients see the change
  }
  await emit(tx, 'supply.order_received', { type: 'supplier_order', id: orderId }, { orderId, jobId: order.job_id, complete });
  const updated = await getSupplierOrder(tx, orderId);
  if (!updated) throw new Error('order vanished');
  return { ok: true, order: updated };
}

export type CancelResult =
  | { ok: true; order: SupplierOrder; distributor: 'cancelled' | 'staff_must_cancel' }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_cancellable'; status: string }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

/**
 * Cancels an order whose tires have not arrived. An integrated distributor is told; a manual one
 * must be cancelled by staff on the distributor's side, and the answer says so.
 */
export async function cancelSupplierOrder(tx: Tx, distributors: Distributors, orderId: string, expectedVersion: number | null, reason: string): Promise<CancelResult> {
  const order = (await tx.query<OrderRow & { distributor_key: string; account_ref: string }>(
    `select ${ORDER_COLUMNS.split(', ').map((c) => `o.${c.trim()}`).join(', ')}, a.distributor_key, a.account_ref
       from supply.supplier_orders o join supply.distributor_accounts a on a.id = o.distributor_account_id
      where o.id = $1 for update of o`,
    [orderId],
  )).rows[0];
  if (!order) return { ok: false, reason: 'not_found' };
  if (expectedVersion !== null && order.version !== expectedVersion) return { ok: false, reason: 'version_conflict', currentVersion: order.version };
  if (!['draft', 'placed', 'confirmed', 'shipped'].includes(order.status)) return { ok: false, reason: 'not_cancellable', status: order.status };
  const distributor = distributors[order.distributor_key];
  const answer = distributor ? await distributor.cancelOrder({ orderId, externalRef: order.external_ref, accountRef: order.account_ref }) : 'staff_must_cancel';
  await tx.query("update supply.supplier_orders set status = 'cancelled', cancelled_at = now() where id = $1", [orderId]);
  if (order.job_id) await resolveOpenException(tx, order.job_id, 'tires_late');
  await emit(tx, 'supply.order_cancelled', { type: 'supplier_order', id: orderId }, { orderId, jobId: order.job_id, reason });
  const updated = await getSupplierOrder(tx, orderId);
  if (!updated) throw new Error('order vanished');
  return { ok: true, order: updated, distributor: answer };
}

/** Cancels the live order of a job that was cancelled, if its tires have not arrived. */
export async function cancelOrderForCancelledJob(tx: Tx, distributors: Distributors, jobId: string): Promise<boolean> {
  const live = await tx.query<{ id: string }>("select id from supply.supplier_orders where job_id = $1 and status in ('draft', 'placed', 'confirmed', 'shipped')", [jobId]);
  if (!live.rows[0]) return false;
  const r = await cancelSupplierOrder(tx, distributors, live.rows[0].id, null, 'job_cancelled');
  return r.ok;
}

// Deadlines ----------------------------------------------------------------

/** Organizations with orders past a deadline not yet flagged (the workers' system role sees only this). */
export async function orgsWithLateOrders(tx: Tx, limit = 100): Promise<string[]> {
  const { rows } = await tx.query<{ org_id: string }>(
    `select distinct org_id from supply.supplier_orders
      where late_at is null and ((status in ('draft', 'placed') and confirm_by < now())
                              or (status in ('draft', 'placed', 'confirmed', 'shipped') and receive_by < now()))
      limit $1`,
    [limit],
  );
  return rows.map((r) => r.org_id);
}

/**
 * Flags one organization's late orders: each gets late_at and its job a tires_late exception saying
 * which deadline passed. Flagged once; the tires arriving (or the order being cancelled) closes it.
 */
export async function flagLateOrders(tx: Tx, limit = 200): Promise<number> {
  const { rows } = await tx.query<{ id: string; job_id: string | null; stage: 'confirm' | 'receive' }>(
    `select id, job_id, case when status in ('draft', 'placed') and confirm_by < now() and not (receive_by < now()) then 'confirm' else 'receive' end as stage
       from supply.supplier_orders
      where late_at is null and ((status in ('draft', 'placed') and confirm_by < now())
                              or (status in ('draft', 'placed', 'confirmed', 'shipped') and receive_by < now()))
      order by receive_by limit $1 for update skip locked`,
    [limit],
  );
  for (const r of rows) {
    await tx.query('update supply.supplier_orders set late_at = now() where id = $1', [r.id]);
    if (r.job_id) await openException(tx, r.job_id, 'tires_late', { orderId: r.id, stage: r.stage });
    await emit(tx, 'supply.order_late', { type: 'supplier_order', id: r.id }, { orderId: r.id, jobId: r.job_id, stage: r.stage });
  }
  return rows.length;
}

// Stock ----------------------------------------------------------------------

/** Tires on hand at hubs and vans, by location and product, derived from the stock moves. */
export async function onHand(tx: Tx, locationId: string | null): Promise<Array<{ locationId: string; productId: string; description: string; quantity: number }>> {
  const { rows } = await tx.query<{ location_id: string; tire_product_id: string; quantity: number }>(
    `select h.location_id, h.tire_product_id, h.quantity from supply.on_hand h
       join supply.stock_locations l on l.id = h.location_id and l.kind in ('hub', 'van')
      where h.tire_product_id is not null and h.quantity <> 0 and ($1::uuid is null or h.location_id = $1::uuid)
      order by h.location_id, h.tire_product_id`,
    [locationId],
  );
  const products = await tireProductsByIds(tx, [...new Set(rows.map((r) => r.tire_product_id))]);
  return rows.map((r) => ({ locationId: r.location_id, productId: r.tire_product_id, description: products.get(r.tire_product_id)?.description ?? 'Unknown tire', quantity: r.quantity }));
}

/**
 * Stock levels and recent use per tire, for reorder suggestions (ADR 0029). Only tires the company
 * keeps in stock count: a tire bought for a particular job neither uses stock when it is fitted nor
 * counts as free while it waits in the hub for that job.
 */
export async function stockUsage(tx: Tx, since: Date): Promise<Array<{ productId: string; description: string; freeOnHand: number; onOrder: number; usedFromStock: number }>> {
  const { rows } = await tx.query<{ tire_product_id: string; on_hand: number; reserved: number; on_order: number; used: number }>(
    `with on_hand as (
       select h.tire_product_id, sum(h.quantity)::int as qty from supply.on_hand h
         join supply.stock_locations l on l.id = h.location_id and l.kind in ('hub', 'van')
        where h.tire_product_id is not null group by 1),
     installed as (
       select job_id, tire_product_id from supply.stock_moves where reason = 'install' and job_id is not null group by 1, 2),
     reserved as (
       select l.tire_product_id, sum(l.quantity)::int as qty from supply.supplier_order_lines l
         join supply.supplier_orders o on o.id = l.supplier_order_id and o.status = 'received'
        where l.job_id is not null
          and not exists (select 1 from installed i where i.job_id = l.job_id and i.tire_product_id = l.tire_product_id)
        group by 1),
     on_order as (
       select l.tire_product_id, sum(l.quantity)::int as qty from supply.supplier_order_lines l
         join supply.supplier_orders o on o.id = l.supplier_order_id and o.status in ('draft', 'placed', 'confirmed', 'shipped')
        where l.job_id is null group by 1),
     used as (
       select m.tire_product_id, sum(m.quantity)::int as qty from supply.stock_moves m
        where m.reason = 'install' and m.tire_product_id is not null and m.moved_at >= $1
          and not exists (select 1 from supply.supplier_order_lines l where l.job_id = m.job_id and l.tire_product_id = m.tire_product_id)
        group by 1)
     select p.tire_product_id, coalesce(h.qty, 0) as on_hand, coalesce(r.qty, 0) as reserved, coalesce(o.qty, 0) as on_order, coalesce(u.qty, 0) as used
       from (select tire_product_id from on_hand union select tire_product_id from used union select tire_product_id from on_order) p
       left join on_hand h using (tire_product_id)
       left join reserved r using (tire_product_id)
       left join on_order o using (tire_product_id)
       left join used u using (tire_product_id)
      order by p.tire_product_id`,
    [since],
  );
  const products = await tireProductsByIds(tx, rows.map((r) => r.tire_product_id));
  return rows.map((r) => ({
    productId: r.tire_product_id,
    description: products.get(r.tire_product_id)?.description ?? 'Unknown tire',
    freeOnHand: r.on_hand - r.reserved,
    onOrder: r.on_order,
    usedFromStock: r.used,
  }));
}
