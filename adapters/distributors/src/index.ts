/**
 * Tire distributors behind one interface. Business code depends on the matching port in
 * @lugsy/supply and never names a distributor (rule 9). Each connection is chosen per distributor
 * account by its key.
 *
 * - manual: staff order on the distributor's own site or by phone, then record the confirmation in
 *   LUGSY. LUGSY still tracks the deadlines and receiving. Works with any distributor, from day one.
 * - test: answers like an integrated distributor, in memory, for development and tests. Never
 *   available in production.
 *
 * An integrated aggregator connection goes here once one is chosen and its credentials exist.
 */

export interface OrderLine {
  productId: string;
  /** Manufacturer part number and barcode from the catalog, when known. */
  mpn: string | null;
  upc: string | null;
  quantity: number;
}

export interface PlaceOrderInput {
  /** LUGSY's order id: the purchase-order number. */
  orderId: string;
  /** Stable across retries of one attempt; an integrated distributor must dedupe on it. */
  idempotencyKey: string;
  accountRef: string;
  lines: OrderLine[];
  deliverTo: { locationId: string; name: string };
}

export type PlacedOrder =
  | { status: 'placed'; externalRef: string | null }
  | { status: 'confirmed'; externalRef: string; promisedAt: string | null; unitCosts: Record<string, number> };

export interface Distributor {
  readonly key: string;
  /** Whether orders go out automatically. Manual orders wait for staff to place and confirm them. */
  readonly integrated: boolean;
  placeOrder(input: PlaceOrderInput): Promise<PlacedOrder>;
  cancelOrder(input: { orderId: string; externalRef: string | null; accountRef: string }): Promise<'cancelled' | 'staff_must_cancel'>;
}

export const manualDistributor: Distributor = {
  key: 'manual',
  integrated: false,
  async placeOrder() {
    return { status: 'placed', externalRef: null };
  },
  async cancelOrder() {
    return 'staff_must_cancel';
  },
};

/** An in-memory distributor that confirms at once (or never, when told to), for tests and development. */
export function createTestDistributor(options: { promiseHours?: number; nowMs?: () => number } = {}) {
  const orders = new Map<string, PlaceOrderInput>();
  const byKey = new Map<string, PlacedOrder>();
  let mode: 'confirm' | 'silent' = 'confirm';
  const distributor: Distributor = {
    key: 'test',
    integrated: true,
    async placeOrder(input) {
      // Like a real distributor: the same idempotency key returns the first answer.
      const seen = byKey.get(input.idempotencyKey);
      if (seen) return seen;
      orders.set(input.orderId, input);
      const now = (options.nowMs ?? Date.now)();
      const answer: PlacedOrder =
        mode === 'silent'
          ? { status: 'placed', externalRef: `TEST-${input.orderId.slice(-8).toUpperCase()}` }
          : {
              status: 'confirmed',
              externalRef: `TEST-${input.orderId.slice(-8).toUpperCase()}`,
              promisedAt: new Date(now + (options.promiseHours ?? 20) * 3_600_000).toISOString(),
              unitCosts: Object.fromEntries(input.lines.map((l) => [l.productId, 9_500])),
            };
      byKey.set(input.idempotencyKey, answer);
      return answer;
    },
    async cancelOrder(input) {
      orders.delete(input.orderId);
      return 'cancelled';
    },
  };
  return {
    distributor,
    /** 'silent': orders are accepted but never confirmed, to exercise deadlines. */
    setMode(m: 'confirm' | 'silent') {
      mode = m;
    },
    orders: () => [...orders.values()],
  };
}

/** The distributors available to a deployment, by key. The test distributor is refused in production. */
export function distributorsFrom(settings: { NODE_ENV: string; ENABLE_TEST_DISTRIBUTOR?: boolean | undefined }): Record<string, Distributor> {
  const all: Record<string, Distributor> = { manual: manualDistributor };
  if (settings.NODE_ENV !== 'production' && settings.ENABLE_TEST_DISTRIBUTOR !== false) all.test = createTestDistributor().distributor;
  return all;
}
