import { emit, type Tx } from '@lugsy/core';
import type { PaymentGateway, ProviderEvent } from '../domain/gateway';

/*
 * Cards customers save when booking online. The provider's own form collects the card; LUGSY keeps the
 * provider's references and whether the card is saved, nothing more. A saved card is charged after
 * the install (createPayment); one that will never be charged is removed.
 */

type Row = {
  id: string; provider: string; account_ref: string; setup_ref: string; customer_ref: string | null; payment_method_ref: string | null;
  status: 'pending' | 'saved' | 'failed' | 'removed'; failure_code: string | null; booking_id: string; job_id: string | null;
};
const COLUMNS = 'id, provider, account_ref, setup_ref, customer_ref, payment_method_ref, status, failure_code, booking_id, job_id';

export interface CardSetupRecord {
  id: string;
  status: Row['status'];
  bookingId: string;
  jobId: string | null;
  failureCode: string | null;
}
const toRecord = (r: Row): CardSetupRecord => ({ id: r.id, status: r.status, bookingId: r.booking_id, jobId: r.job_id, failureCode: r.failure_code });

export type StartCardSetupResult =
  /** accountRef: the organization's account with the provider, which the provider's card form needs. */
  | { ok: true; cardSetupId: string; clientSecret: string; provider: string; accountRef: string }
  | { ok: false; reason: 'no_account' | 'account_not_enabled' };

/**
 * Starts saving a card for an online booking, or picks the existing setup up again, so a retried
 * booking gets the same card form back.
 */
export async function startCardSetup(tx: Tx, gateway: PaymentGateway, bookingId: string): Promise<StartCardSetupResult> {
  const account = (await tx.query<{ account_ref: string; charges_enabled: boolean }>('select account_ref, charges_enabled from money.provider_accounts')).rows[0];
  if (!account) return { ok: false, reason: 'no_account' };
  if (!account.charges_enabled) return { ok: false, reason: 'account_not_enabled' };
  const orgId = (await tx.query<{ id: string }>('select (select core.current_org_id())::text as id')).rows[0]?.id ?? '';
  const existing = (await tx.query<Row>(`select ${COLUMNS} from money.card_setups where booking_id = $1 and status <> 'removed' order by id limit 1`, [bookingId])).rows[0];
  if (existing) {
    // Read the existing setup back rather than create it again: provider idempotency keys expire.
    return { ok: true, cardSetupId: existing.id, clientSecret: await gateway.cardSetupSecret(existing.setup_ref, existing.account_ref), provider: existing.provider, accountRef: existing.account_ref };
  }
  const setupId = (await tx.query<{ id: string }>('select core.uuid_v7() as id')).rows[0]?.id ?? '';
  const setup = await gateway.setupCard({ setupId, orgId, bookingId, accountRef: account.account_ref });
  await tx.query(
    `insert into money.card_setups (id, org_id, provider, account_ref, setup_ref, customer_ref, booking_id)
     values ($1, (select core.current_org_id()), $2, $3, $4, $5, $6)`,
    [setupId, gateway.key, account.account_ref, setup.setupRef, setup.customerRef, bookingId],
  );
  return { ok: true, cardSetupId: setupId, clientSecret: setup.clientSecret, provider: gateway.key, accountRef: account.account_ref };
}

async function markSaved(tx: Tx, r: Row, paymentMethodRef: string): Promise<void> {
  await tx.query("update money.card_setups set status = 'saved', payment_method_ref = $2, failure_code = null where id = $1", [r.id, paymentMethodRef]);
  await emit(tx, 'card.saved', { type: 'card_setup', id: r.id }, { cardSetupId: r.id, bookingId: r.booking_id });
}

export type CardCheck = 'saved' | 'processing' | 'incomplete' | 'removed';

/**
 * Whether the customer has finished saving the card. Asks the provider when LUGSY has not heard yet,
 * so a booking can be confirmed even before the provider's webhook arrives.
 */
export async function checkCardSaved(tx: Tx, gateway: PaymentGateway, cardSetupId: string): Promise<CardCheck> {
  const r = (await tx.query<Row>(`select ${COLUMNS} from money.card_setups where id = $1 for update`, [cardSetupId])).rows[0];
  if (!r || r.status === 'removed') return 'removed';
  if (r.status === 'saved') return 'saved';
  const state = await gateway.cardSetupStatus(r.setup_ref, r.account_ref);
  if (state.status === 'succeeded' && state.paymentMethodRef) {
    await markSaved(tx, r, state.paymentMethodRef);
    return 'saved';
  }
  return state.status === 'processing' ? 'processing' : 'incomplete';
}

export type CardEventResult =
  | { result: 'applied' | 'already_applied'; bookingId: string; cardSetupId: string; saved: boolean }
  | { result: 'unknown_card_setup' | 'account_mismatch' };

/** A verified card setup webhook: records the saved card (or the failed attempt). The caller confirms the booking. */
export async function applyCardEvent(tx: Tx, provider: string, event: Extract<ProviderEvent, { kind: 'card_saved' | 'card_setup_failed' }>): Promise<CardEventResult> {
  const r = (await tx.query<Row>(`select ${COLUMNS} from money.card_setups where provider = $1 and setup_ref = $2 for update`, [provider, event.providerRef])).rows[0];
  if (!r) return { result: 'unknown_card_setup' };
  if (event.accountRef && event.accountRef !== r.account_ref) return { result: 'account_mismatch' };
  const base = { bookingId: r.booking_id, cardSetupId: r.id };
  if (event.kind === 'card_saved') {
    if (r.status === 'saved' || r.status === 'removed' || !event.paymentMethodRef) return { result: 'already_applied', ...base, saved: r.status === 'saved' };
    await markSaved(tx, r, event.paymentMethodRef);
    return { result: 'applied', ...base, saved: true };
  }
  // A failed attempt: the customer can try another card on the same form, so the setup stays open.
  if (r.status !== 'pending') return { result: 'already_applied', ...base, saved: r.status === 'saved' };
  await tx.query('update money.card_setups set failure_code = $2 where id = $1', [r.id, event.failureCode ?? 'setup_failed']);
  return { result: 'applied', ...base, saved: false };
}

/** Ties a saved card to the job it will pay for. */
export async function linkCardToJob(tx: Tx, cardSetupId: string, jobId: string): Promise<void> {
  await tx.query("update money.card_setups set job_id = $2 where id = $1 and status = 'saved'", [cardSetupId, jobId]);
}

/** Forgets a card that will never be charged: the booking failed, or the customer was erased. */
export async function removeCardSetup(tx: Tx, cardSetupId: string): Promise<void> {
  await tx.query("update money.card_setups set status = 'removed', customer_ref = null, payment_method_ref = null where id = $1 and status <> 'removed'", [cardSetupId]);
}

/** Removes the saved cards of these jobs (a customer's erasure). Returns how many were removed. */
export async function removeCardsForJobs(tx: Tx, jobIds: readonly string[]): Promise<number> {
  if (jobIds.length === 0) return 0;
  const { rows } = await tx.query(
    "update money.card_setups set status = 'removed', customer_ref = null, payment_method_ref = null where job_id = any($1::uuid[]) and status <> 'removed' returning id",
    [jobIds],
  );
  return rows.length;
}

/** The saved card for a job, if one can still be charged on this account. */
export async function savedCardForJob(tx: Tx, jobId: string, accountRef: string): Promise<{ id: string; customerRef: string; paymentMethodRef: string } | null> {
  const r = (await tx.query<Row>(`select ${COLUMNS} from money.card_setups where job_id = $1 and status = 'saved' and account_ref = $2`, [jobId, accountRef])).rows[0];
  return r?.customer_ref && r.payment_method_ref ? { id: r.id, customerRef: r.customer_ref, paymentMethodRef: r.payment_method_ref } : null;
}

/** The card setup a provider reference belongs to: lets a webhook find the booking to confirm. */
export async function cardSetupByRef(tx: Tx, provider: string, setupRef: string): Promise<CardSetupRecord | null> {
  const r = (await tx.query<Row>(`select ${COLUMNS} from money.card_setups where provider = $1 and setup_ref = $2`, [provider, setupRef])).rows[0];
  return r ? toRecord(r) : null;
}

export async function getCardSetup(tx: Tx, cardSetupId: string): Promise<CardSetupRecord | null> {
  const r = (await tx.query<Row>(`select ${COLUMNS} from money.card_setups where id = $1`, [cardSetupId])).rows[0];
  return r ? toRecord(r) : null;
}
