/**
 * Supply against real Postgres: ordering a job's tires, deadlines, receiving, stock and exceptions.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createJob, getJob, listExceptions, transitionJob } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import {
  cancelOrderForCancelledJob,
  cancelSupplierOrder,
  confirmSupplierOrder,
  createDistributorAccount,
  createStockLocation,
  flagLateOrders,
  listSupplierOrders,
  onHand,
  orderTiresForJob,
  receiveSupplierOrder,
  type DistributorPort,
} from '../src/public';

/** The rows of a page; a refused cursor fails the test. */
const items = <T>(r: { ok: true; items: T[] } | { ok: false; reason: string }): T[] => {
  if (!r.ok) throw new Error(r.reason);
  return r.items;
};
const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), tech: randomUUID() };
const org = randomUUID();
const other = randomUUID();
async function as<T>(who: keyof typeof u, fn: (tx: Tx, p: Principal) => Promise<T>, orgId = org): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};

// Distributors: one that confirms at once (integrated), one that leaves it to staff (manual).
const calls: string[] = [];
const integrated: DistributorPort = {
  key: 'fast',
  integrated: true,
  async placeOrder(i) {
    calls.push(`place:${i.orderId}`);
    return { status: 'confirmed', externalRef: `F-${i.orderId.slice(-6)}`, promisedAt: new Date(Date.now() + 86_400_000).toISOString(), unitCosts: Object.fromEntries(i.lines.map((l) => [l.productId, 9_000])) };
  },
  async cancelOrder(i) {
    calls.push(`cancel:${i.orderId}`);
    return 'cancelled';
  },
};
const manual: DistributorPort = { key: 'manual', integrated: false, placeOrder: async () => ({ status: 'placed', externalRef: null }), cancelOrder: async () => 'staff_must_cancel' };
const distributors = { fast: integrated, manual };

const product = { id: randomUUID(), upc: String(Date.now()).padStart(12, '0').slice(-12) };
let slot = 0;

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Supply Boss' }, { id: u.tech, displayName: 'Supply Tech' }],
    organizations: [
      { id: org, name: 'Supply Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Other Supply Co', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.tech, roleKeys: ['technician'] },
      { orgId: other, userId: u.boss, roleKeys: ['owner'] },
    ],
  });
  await owner.query(
    `insert into catalog.tire_products (id, brand, model, size, identifiers) values ($1, 'Michelin', 'Defender2', '225/65R17', $2::jsonb)`,
    [product.id, JSON.stringify({ upc: product.upc, mpn: 'MI-D2-22565' })],
  );
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
  });
});

/** A booked job for four tires, `withProduct` deciding whether the tire is a catalog tire. */
async function bookedJob(withProduct = true, daysOut = 4): Promise<string> {
  slot += 1;
  const start = Date.now() + daysOut * 86_400_000 + slot * 3_600_000;
  return as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Supply Customer', marketingOk: false, allowDuplicate: true }));
    const v = await addVehicle(tx, c.customer.id, { make: 'Subaru', model: 'Outback', frontTireSize: '225/65R17' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '3 Stock St', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Michelin Defender2 225/65R17', unitPriceCents: 15000, ...(withProduct ? { productId: product.id } : {}) }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    return ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: new Date(start).toISOString(), end: new Date(start + 7_200_000).toISOString() } })).job.id;
  });
}

describe('setting up', () => {
  it('needs a default account and hub before it can order', async () => {
    const jobId = await bookedJob();
    expect(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).toEqual({ ok: false, reason: 'no_account' });
    expect(await as('boss', (tx) => createDistributorAccount(tx, distributors, { distributorKey: 'nope', name: 'Nope', accountRef: 'X', isDefault: true, settings: { autoOrder: true, confirmLeadHours: 24, receiveLeadHours: 3 } }))).toEqual({ ok: false, reason: 'unknown_distributor' });
    const acct = ok(await as('boss', (tx) => createDistributorAccount(tx, distributors, { distributorKey: 'fast', name: 'Fast Tire Supply', accountRef: 'D-100', isDefault: true, settings: { autoOrder: true, confirmLeadHours: 24, receiveLeadHours: 3 } })));
    expect(acct.account).toMatchObject({ distributorKey: 'fast', isDefault: true, settings: { confirmLeadHours: 24 } });
    expect(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).toEqual({ ok: false, reason: 'no_hub' });
    ok(await as('boss', (tx) => createStockLocation(tx, { kind: 'hub', name: 'Main Hub', isDefaultHub: true })));
    expect(await as('boss', (tx) => createStockLocation(tx, { kind: 'van', name: 'Van stock', isDefaultHub: false }))).toEqual({ ok: false, reason: 'van_required' });
  });
});

describe('ordering and receiving', () => {
  it('orders a job’s tires with deadlines, moves the job along, and never orders twice', async () => {
    const jobId = await bookedJob(true, 4);
    const placed = ok(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).order;
    expect(placed).toMatchObject({ jobId, status: 'confirmed', lateAt: null, totalCents: 36_000, lines: [{ productId: product.id, description: 'Michelin Defender2 225/65R17', quantity: 4, receivedQuantity: 0, unitCostCents: 9_000 }] });
    const job = await as('boss', (tx, p) => getJob(tx, p, jobId));
    expect(job?.status).toBe('tires_ordered');
    // Deadlines count back from the window: confirm a day before, tires in three hours before.
    expect(Date.parse(job?.window.start ?? '') - Date.parse(placed.receiveBy ?? '')).toBe(3 * 3_600_000);
    expect(Date.parse(job?.window.start ?? '') - Date.parse(placed.confirmBy ?? '')).toBe(24 * 3_600_000);
    expect(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).toEqual({ ok: false, reason: 'already_ordered', orderId: placed.id });
  });

  it('receives by barcode and product in parts, refuses what was not ordered or is too many, then marks the job ready', async () => {
    const jobId = await bookedJob(true, 5);
    const order = ok(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).order;
    expect(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ upc: '000000000000', quantity: 1 }], p.userId))).toEqual({ ok: false, reason: 'unknown_barcode', upc: '000000000000' });
    expect(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ productId: randomUUID(), quantity: 1 }], p.userId))).toMatchObject({ ok: false, reason: 'not_on_order' });
    expect(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ productId: product.id, quantity: 5 }], p.userId))).toEqual({ ok: false, reason: 'too_many', productId: product.id, remaining: 4 });

    const part = ok(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ upc: product.upc, quantity: 3 }], p.userId))).order;
    expect([part.status, part.lines[0]?.receivedQuantity]).toEqual(['confirmed', 3]);
    expect((await as('boss', (tx, p) => getJob(tx, p, jobId)))?.status).toBe('tires_ordered');
    const done = ok(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ productId: product.id, quantity: 1 }], p.userId))).order;
    expect(done.status).toBe('received');
    expect((await as('boss', (tx, p) => getJob(tx, p, jobId)))?.status).toBe('tires_received');
    expect(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ productId: product.id, quantity: 1 }], p.userId))).toEqual({ ok: false, reason: 'not_receivable', status: 'received' });

    const moves = await owner.query("select reason, quantity, scanned_by from supply.stock_moves where job_id = $1 order by moved_at", [jobId]);
    expect(moves.rows.map((m) => [m.reason, m.quantity, m.scanned_by])).toEqual([['receive', 3, u.tech], ['receive', 1, u.tech]]);
    const stock = await as('boss', (tx) => onHand(tx, done.deliverToLocationId));
    expect(stock.find((s) => s.productId === product.id)?.quantity).toBeGreaterThanOrEqual(4);
    await expect(owner.query('update supply.stock_moves set quantity = 9 where job_id = $1', [jobId])).rejects.toThrow();
  });

  it('leaves a manual order for staff to confirm, with costs, and refuses costs for tires not on it', async () => {
    const manualAcct = ok(await as('boss', (tx) => createDistributorAccount(tx, distributors, { distributorKey: 'manual', name: 'Local Wholesale', accountRef: 'LW-7', isDefault: true, settings: { autoOrder: false, confirmLeadHours: 24, receiveLeadHours: 3 } })));
    const jobId = await bookedJob(true, 6);
    const order = ok(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).order;
    expect(order).toMatchObject({ status: 'placed', externalRef: null, distributorAccountId: manualAcct.account.id, totalCents: 0 });
    expect(await as('boss', (tx) => confirmSupplierOrder(tx, order.id, { version: order.version, externalRef: 'LW-55120', unitCosts: [{ productId: randomUUID(), unitCostCents: 100 }] }))).toMatchObject({ ok: false, reason: 'unknown_lines' });
    expect(await as('boss', (tx) => confirmSupplierOrder(tx, order.id, { version: 1, externalRef: 'LW-55120', unitCosts: [] }))).toMatchObject({ ok: false, reason: 'version_conflict' });
    const confirmed = ok(await as('boss', (tx) => confirmSupplierOrder(tx, order.id, { version: order.version, externalRef: 'LW-55120', unitCosts: [{ productId: product.id, unitCostCents: 8_800 }] }))).order;
    expect(confirmed).toMatchObject({ status: 'confirmed', externalRef: 'LW-55120', totalCents: 35_200 });
    // Back to the integrated distributor for the rest of the suite.
    await owner.query('update supply.distributor_accounts set is_default = false where org_id = $1', [org]);
    await owner.query("update supply.distributor_accounts set is_default = true where org_id = $1 and distributor_key = 'fast'", [org]);
  });

  it('cannot order a tire the catalog does not know: it opens one tires_unmatched exception for someone to sort out', async () => {
    const jobId = await bookedJob(false, 7);
    expect(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).toEqual({ ok: false, reason: 'unmatched', lines: 1 });
    expect(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).toEqual({ ok: false, reason: 'unmatched', lines: 1 });
    const open = await as('boss', (tx) => listExceptions(tx, { status: 'open', jobId }).then(items));
    expect(open.map((e) => [e.code, e.details])).toEqual([['tires_unmatched', { lines: 1 }]]);
  });
});

describe('deadlines and cancellations', () => {
  it('flags an order that missed its deadline once, and the tires arriving close the exception', async () => {
    const jobId = await bookedJob(true, 8);
    const order = ok(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).order;
    await owner.query("update supply.supplier_orders set confirm_by = now() - interval '2 hours', receive_by = now() - interval '1 hour' where id = $1", [order.id]);
    expect(await as('boss', (tx) => flagLateOrders(tx))).toBeGreaterThanOrEqual(1);
    expect(await as('boss', (tx) => flagLateOrders(tx))).toBe(0);
    const late = await as('boss', (tx) => listExceptions(tx, { status: 'open', jobId }).then(items));
    expect(late.map((e) => [e.code, e.details])).toEqual([['tires_late', { orderId: order.id, stage: 'receive' }]]);
    ok(await as('tech', (tx, p) => receiveSupplierOrder(tx, order.id, [{ productId: product.id, quantity: 4 }], p.userId)));
    expect(await as('boss', (tx) => listExceptions(tx, { status: 'open', jobId }).then(items))).toEqual([]);
    expect((await as('boss', (tx) => listExceptions(tx, { status: 'resolved', jobId }).then(items))).map((e) => e.code)).toEqual(['tires_late']);
  });

  it('cancels an order with the distributor, and cancels a cancelled job’s order automatically', async () => {
    const jobId = await bookedJob(true, 9);
    const order = ok(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).order;
    expect(await as('boss', (tx) => cancelSupplierOrder(tx, distributors, order.id, 99, 'staff_cancelled'))).toMatchObject({ ok: false, reason: 'version_conflict' });
    const cancelled = ok(await as('boss', (tx) => cancelSupplierOrder(tx, distributors, order.id, order.version, 'staff_cancelled')));
    expect([cancelled.order.status, cancelled.distributor]).toEqual(['cancelled', 'cancelled']);
    // The job is still waiting for tires, so it can be ordered again.
    const again = ok(await as('boss', (tx) => orderTiresForJob(tx, distributors, jobId))).order;
    expect(again.id).not.toBe(order.id);

    const job = await as('boss', (tx, p) => getJob(tx, p, jobId));
    ok(await as('boss', (tx, p) => transitionJob(tx, p, jobId, { to: 'cancelled', version: job?.version ?? 0, reason: 'customer_request' })));
    expect(await as('boss', (tx) => cancelOrderForCancelledJob(tx, distributors, jobId))).toBe(true);
    expect(calls.filter((c) => c === `cancel:${again.id}`)).toHaveLength(1);
  });

  it('records nothing when the distributor fails, and retries with the same idempotency key', async () => {
    const keys: string[] = [];
    let fail = true;
    const flaky: DistributorPort = {
      key: 'fast',
      integrated: true,
      async placeOrder(i) {
        keys.push(i.idempotencyKey);
        if (fail) throw new Error('connection reset');
        return { status: 'placed', externalRef: 'F-RETRY' };
      },
      cancelOrder: async () => 'cancelled',
    };
    const jobId = await bookedJob(true, 10);
    await expect(as('boss', (tx) => orderTiresForJob(tx, { fast: flaky, manual }, jobId))).rejects.toMatchObject({ name: 'DistributorError' });
    expect((await owner.query('select count(*)::int n from supply.supplier_orders where job_id = $1', [jobId])).rows[0]?.n).toBe(0);
    fail = false;
    expect(ok(await as('boss', (tx) => orderTiresForJob(tx, { fast: flaky, manual }, jobId))).order.externalRef).toBe('F-RETRY');
    expect(keys).toEqual([`lugsy-job-${jobId}-1`, `lugsy-job-${jobId}-1`]);
  });

  it('keeps one organization’s orders and stock away from another', async () => {
    expect(await as('boss', (tx) => onHand(tx, null), other)).toEqual([]);
    expect((await as('boss', (tx) => tx.query('select id from supply.supplier_orders'), other)).rows).toEqual([]);
  });

  it('pages through orders newest first without gaps or repeats, and refuses a forged cursor', async () => {
    const all = await as('boss', (tx) => listSupplierOrders(tx, { limit: 200 }).then(items));
    expect(all.length).toBeGreaterThan(2);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < all.length + 1; i += 1) {
      const page = await as('boss', (tx) => listSupplierOrders(tx, { limit: 2, ...(cursor ? { cursor } : {}) }));
      if (!page.ok) throw new Error(page.reason);
      seen.push(...page.items.map((o) => o.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(all.map((o) => o.id));
    expect(await as('boss', (tx) => listSupplierOrders(tx, { limit: 2, cursor: 'not-a-cursor' }))).toEqual({ ok: false, reason: 'bad_cursor' });
  });
});
