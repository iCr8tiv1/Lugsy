/**
 * A tire distributor as the supply module needs it. The distributors adapter implements this;
 * business code never names a distributor (rule 9).
 */
export interface DistributorPort {
  readonly key: string;
  readonly integrated: boolean;
  placeOrder(input: {
    orderId: string;
    /** Stable across retries of the same attempt for a job, so a retried order is never placed twice. */
    idempotencyKey: string;
    accountRef: string;
    lines: Array<{ productId: string; mpn: string | null; upc: string | null; quantity: number }>;
    deliverTo: { locationId: string; name: string };
  }): Promise<{ status: 'placed'; externalRef: string | null } | { status: 'confirmed'; externalRef: string; promisedAt: string | null; unitCosts: Record<string, number> }>;
  cancelOrder(input: { orderId: string; externalRef: string | null; accountRef: string }): Promise<'cancelled' | 'staff_must_cancel'>;
}

export type Distributors = Readonly<Record<string, DistributorPort>>;

/**
 * When the distributor must confirm and when the tires must be in, from the job's window and the
 * account's lead times. A job booked late gets at least an hour to confirm; neither deadline is ever
 * before the other.
 */
export function deadlines(windowStartMs: number, nowMs: number, lead: { confirmLeadHours: number; receiveLeadHours: number }): { confirmBy: number; receiveBy: number } {
  const HOUR = 3_600_000;
  const receiveBy = Math.max(nowMs + HOUR, windowStartMs - lead.receiveLeadHours * HOUR);
  const confirmBy = Math.min(receiveBy, Math.max(nowMs + HOUR, windowStartMs - lead.confirmLeadHours * HOUR));
  return { confirmBy, receiveBy };
}

/** The distributor refused or could not be reached. Callers map it to a retry or a 502; nothing was recorded. */
export class DistributorError extends Error {
  constructor(readonly distributorKey: string, override readonly cause: unknown) {
    super(`distributor ${distributorKey}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'DistributorError';
  }
}
