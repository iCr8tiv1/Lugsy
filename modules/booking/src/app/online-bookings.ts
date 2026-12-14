import type { OnlineBooking } from '@lugsy/contracts';
import { emit, type Tx } from '@lugsy/core';

/*
 * Bookings customers start on a booking page. A booking holds a window while the customer saves a card;
 * confirming it creates the customer, vehicle, location, quote and job. The contact, vehicle and
 * address wait in `details` only until then, and are cleared as soon as the booking is confirmed,
 * fails or expires, so no second copy of anyone's personal details outlives the booking.
 */

export interface OnlineBookingDetails {
  /** textUpdates: the customer ticked "Text me updates". Missing on bookings started before step 17. */
  contact: { name: string; phone: string; email?: string | undefined; textUpdates?: boolean | undefined };
  marketingOk: boolean;
  /** fitment: the catalog vehicle it was picked from (ADR 0035), kept on the customer's vehicle record. */
  vehicle: { year?: number | undefined; make: string; model: string; trim?: string | undefined; tireSize: string; fitment?: { source: string; ref: string } | undefined };
  location: { address: { line1: string; line2?: string | undefined; city: string; region: string; postalCode: string; country: string }; lat: number; lng: number; siteNotes?: string | undefined };
  tire: { description: string; productId: string | null };
}

export interface OnlineBookingRecord extends OnlineBooking {
  holdId: string;
  cardSetupId: string | null;
  /** One of the company's tire offers, or null for a catalog tire. */
  offerId: string | null;
  /** The catalog tire, priced by the company's catalog rules; null for an offer. */
  tireProductId: string | null;
  tireCount: number;
  unitPriceCents: number;
  details: OnlineBookingDetails | null;
  customerId: string | null;
  jobId: string | null;
  requestHash: string;
}

type Row = {
  id: string; status: OnlineBooking['status']; failure_code: string | null; window_start: Date; window_end: Date;
  total_cents: string; currency: string; expires_at: Date; confirmed_at: Date | null; hold_id: string; card_setup_id: string | null;
  offer_id: string | null; tire_product_id: string | null; tire_count: number; unit_price_cents: string; details: OnlineBookingDetails | null;
  customer_id: string | null; job_id: string | null; request_hash: string;
};
const COLUMNS = `id, status, failure_code, window_start, window_end, total_cents, currency, expires_at, confirmed_at, hold_id,
  card_setup_id, offer_id, tire_product_id, tire_count, unit_price_cents, details, customer_id, job_id, request_hash`;
const toRecord = (r: Row): OnlineBookingRecord => ({
  id: r.id,
  status: r.status,
  failureCode: r.failure_code,
  window: { start: r.window_start.toISOString(), end: r.window_end.toISOString() },
  totalCents: Number(r.total_cents),
  currency: r.currency,
  expiresAt: r.expires_at.toISOString(),
  confirmedAt: r.confirmed_at ? r.confirmed_at.toISOString() : null,
  holdId: r.hold_id,
  cardSetupId: r.card_setup_id,
  offerId: r.offer_id,
  tireProductId: r.tire_product_id,
  tireCount: r.tire_count,
  unitPriceCents: Number(r.unit_price_cents),
  details: r.details,
  customerId: r.customer_id,
  jobId: r.job_id,
  requestHash: r.request_hash,
});

/** The customer-safe view: status, window and price; never contact details or internal references. */
export const publicView = (b: OnlineBookingRecord): OnlineBooking => ({
  id: b.id,
  status: b.status,
  failureCode: b.failureCode,
  window: b.window,
  totalCents: b.totalCents,
  currency: b.currency,
  expiresAt: b.expiresAt,
  confirmedAt: b.confirmedAt,
});

export async function findOnlineBookingByKey(tx: Tx, idempotencyKey: string): Promise<OnlineBookingRecord | null> {
  const { rows } = await tx.query<Row>(`select ${COLUMNS} from booking.online_bookings where idempotency_key = $1`, [idempotencyKey]);
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function getOnlineBooking(tx: Tx, bookingId: string, opts: { lock?: boolean } = {}): Promise<OnlineBookingRecord | null> {
  const { rows } = await tx.query<Row>(`select ${COLUMNS} from booking.online_bookings where id = $1${opts.lock ? ' for update' : ''}`, [bookingId]);
  return rows[0] ? toRecord(rows[0]) : null;
}

export interface StartOnlineBooking {
  idempotencyKey: string;
  requestHash: string;
  window: { start: string; end: string };
  offerId: string | null;
  tireProductId?: string | null | undefined;
  tireCount: number;
  unitPriceCents: number;
  totalCents: number;
  currency: string;
  holdId: string;
  expiresAt: string;
  details: OnlineBookingDetails;
}

/** Records a new online booking awaiting its card. The caller has already checked the key is new. */
export async function startOnlineBooking(tx: Tx, input: StartOnlineBooking): Promise<OnlineBookingRecord> {
  const { rows } = await tx.query<Row>(
    `insert into booking.online_bookings (org_id, idempotency_key, request_hash, window_start, window_end, offer_id, tire_product_id, tire_count,
                                          unit_price_cents, total_cents, currency, hold_id, expires_at, details)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     returning ${COLUMNS}`,
    [input.idempotencyKey, input.requestHash, input.window.start, input.window.end, input.offerId, input.tireProductId ?? null, input.tireCount,
      input.unitPriceCents, input.totalCents, input.currency, input.holdId, input.expiresAt, JSON.stringify(input.details)],
  );
  const b = toRecord(rows[0] as Row);
  await emit(tx, 'booking.requested', { type: 'online_booking', id: b.id }, {
    bookingId: b.id, windowStart: b.window.start, windowEnd: b.window.end, totalCents: b.totalCents, currency: b.currency,
  });
  return b;
}

export async function attachCardSetup(tx: Tx, bookingId: string, cardSetupId: string): Promise<void> {
  await tx.query('update booking.online_bookings set card_setup_id = $2 where id = $1', [bookingId, cardSetupId]);
}

/** Marks a booking confirmed and clears its copy of the customer's details (now in the customer record). */
export async function markOnlineBookingConfirmed(tx: Tx, bookingId: string, refs: { customerId: string; jobId: string }): Promise<OnlineBookingRecord> {
  const { rows } = await tx.query<Row>(
    `update booking.online_bookings set status = 'confirmed', customer_id = $2, job_id = $3, confirmed_at = now(), details = null, failure_code = null
      where id = $1 and status = 'awaiting_card' returning ${COLUMNS}`,
    [bookingId, refs.customerId, refs.jobId],
  );
  if (!rows[0]) throw new Error(`online booking ${bookingId} is not awaiting its card`);
  await emit(tx, 'booking.confirmed', { type: 'online_booking', id: bookingId }, { bookingId, jobId: refs.jobId, customerId: refs.customerId });
  return toRecord(rows[0]);
}

/** Ends a booking that will not become a job (expired, window filled, prices changed) and clears its details. */
export async function markOnlineBookingFailed(tx: Tx, bookingId: string, failureCode: string): Promise<OnlineBookingRecord> {
  const status = failureCode === 'expired' ? 'expired' : 'failed';
  const { rows } = await tx.query<Row>(
    `update booking.online_bookings set status = $2, failure_code = $3, details = null where id = $1 and status = 'awaiting_card' returning ${COLUMNS}`,
    [bookingId, status, failureCode],
  );
  if (!rows[0]) throw new Error(`online booking ${bookingId} is not awaiting its card`);
  await emit(tx, 'booking.failed', { type: 'online_booking', id: bookingId }, { bookingId, failureCode });
  return toRecord(rows[0]);
}

/** How long an unconfirmed booking keeps its details after its hold expires. */
const ABANDONED_AFTER = "interval '24 hours'";

/**
 * Organizations with bookings abandoned for a day (run as the workers' system role, which may see
 * only this). Bounded, so one sweep never grows without limit.
 */
export async function orgsWithAbandonedBookings(tx: Tx, limit = 100): Promise<string[]> {
  const { rows } = await tx.query<{ org_id: string }>(
    `select distinct org_id from booking.online_bookings where status = 'awaiting_card' and expires_at < now() - ${ABANDONED_AFTER} limit $1`,
    [limit],
  );
  return rows.map((r) => r.org_id);
}

/** Expires one organization's abandoned bookings: clears their details and records why. Returns how many. */
export async function expireAbandonedBookings(tx: Tx, limit = 500): Promise<number> {
  const { rows } = await tx.query<{ id: string }>(
    `select id from booking.online_bookings where status = 'awaiting_card' and expires_at < now() - ${ABANDONED_AFTER} order by expires_at limit $1 for update skip locked`,
    [limit],
  );
  for (const r of rows) await markOnlineBookingFailed(tx, r.id, 'expired');
  return rows.length;
}
