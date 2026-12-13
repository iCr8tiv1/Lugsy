import type { z } from 'zod';
import type { Payment, RequestRefundRequest } from '@lugsy/contracts';
import { emit, lockFor, type Principal, type Tx } from '@lugsy/core';
import { jobPaymentFacts, markPaid } from '@lugsy/jobs';
import { isPermanentProviderError, type PaymentGateway, type ProviderEvent } from '../domain/gateway';
import { balances, captureEntries, refundEntries, type Entry } from '../domain/ledger';
import { applyCardEvent, savedCardForJob } from './card-setups';

/*
 * Payments and refunds. Every money movement posts a balanced ledger transaction (the database checks
 * the balance at commit). State moves only forward and only once: each provider event is recorded and
 * acted on a single time, captures and refunds are posted when their status first changes, and a job
 * becomes paid only here.
 */

type PaymentRow = {
  id: string; job_id: string; status: Payment['status']; provider: string; provider_ref: string; amount_cents: string;
  refunded_cents: string; currency: string; account_ref: string | null; failure_code: string | null; version: number; created_at: Date;
  card_setup_id: string | null;
};
type RefundRow = {
  id: string; payment_id: string; amount_cents: string; currency: string; reason: Payment['refunds'][number]['reason'];
  status: Payment['refunds'][number]['status']; provider_ref: string | null; failure_code: string | null; created_at: Date;
};
const PAYMENT_COLUMNS = 'id, job_id, status, provider, provider_ref, amount_cents, refunded_cents, currency, account_ref, failure_code, card_setup_id, version, created_at';
const REFUND_COLUMNS = 'id, payment_id, amount_cents, currency, reason, status, provider_ref, failure_code, created_at';
const LIVE = ['pending', 'authorized', 'captured', 'partially_refunded'];

async function view(tx: Tx, rows: PaymentRow[]): Promise<Payment[]> {
  if (rows.length === 0) return [];
  const refunds = await tx.query<RefundRow>(`select ${REFUND_COLUMNS} from money.refunds where payment_id = any($1::uuid[]) order by created_at, id`, [rows.map((r) => r.id)]);
  return rows.map((r) => ({
    id: r.id,
    jobId: r.job_id,
    status: r.status,
    amountCents: Number(r.amount_cents),
    refundedCents: Number(r.refunded_cents),
    currency: r.currency,
    provider: r.provider,
    failureCode: r.failure_code,
    savedCard: r.card_setup_id !== null,
    refunds: refunds.rows
      .filter((f) => f.payment_id === r.id)
      .map((f) => ({ id: f.id, amountCents: Number(f.amount_cents), status: f.status, reason: f.reason, failureCode: f.failure_code, createdAt: f.created_at.toISOString() })),
    version: r.version,
    createdAt: r.created_at.toISOString(),
  }));
}

async function postTransaction(tx: Tx, jobId: string, currency: string, entries: Entry[]): Promise<string> {
  const b = balances(entries);
  if (b.debitCents !== b.creditCents) throw new Error(`refusing to post an unbalanced transaction (${b.debitCents} vs ${b.creditCents})`);
  const txnId = (await tx.query<{ id: string }>('select core.uuid_v7() as id')).rows[0]?.id ?? '';
  for (const e of entries) {
    await tx.query(
      `insert into money.ledger_entries (org_id, txn_id, account, debit_cents, credit_cents, currency, job_id, memo)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7)`,
      [txnId, e.account, e.debitCents, e.creditCents, currency, jobId, e.memo],
    );
  }
  return txnId;
}

// Provider account ----------------------------------------------------

type AccountRow = { provider: string; account_ref: string; charges_enabled: boolean; updated_at: Date };
const toAccount = (r: AccountRow) => ({ provider: r.provider, accountRef: r.account_ref, chargesEnabled: r.charges_enabled, updatedAt: r.updated_at.toISOString() });

export async function getProviderAccount(tx: Tx) {
  const { rows } = await tx.query<AccountRow>('select provider, account_ref, charges_enabled, updated_at from money.provider_accounts');
  return rows[0] ? toAccount(rows[0]) : null;
}

export type SetAccountResult = { ok: true; account: NonNullable<Awaited<ReturnType<typeof getProviderAccount>>> } | { ok: false; reason: 'account_not_found' };

/** Connects the organization's account at the provider, after the provider confirms it exists. */
export async function setProviderAccount(tx: Tx, gateway: PaymentGateway, accountRef: string): Promise<SetAccountResult> {
  const status = await gateway.accountStatus(accountRef);
  if (!status.exists) return { ok: false, reason: 'account_not_found' };
  const { rows } = await tx.query<AccountRow>(
    `insert into money.provider_accounts (org_id, provider, account_ref, charges_enabled)
     values ((select core.current_org_id()), $1, $2, $3)
     on conflict (org_id) do update set provider = excluded.provider, account_ref = excluded.account_ref, charges_enabled = excluded.charges_enabled
     returning provider, account_ref, charges_enabled, updated_at`,
    [gateway.key, accountRef, status.chargesEnabled],
  );
  const account = toAccount(rows[0] as AccountRow);
  await emit(tx, 'payment.account_connected', { type: 'payment_account', id: (await tx.query<{ id: string }>('select (select core.current_org_id())::text as id')).rows[0]?.id ?? '' }, {
    provider: account.provider,
    chargesEnabled: account.chargesEnabled,
  });
  return { ok: true, account };
}

// Payments ------------------------------------------------------------

export type CreatePaymentResult =
  | { ok: true; payment: Payment; clientSecret: string; accountRef: string }
  | { ok: false; reason: 'job_not_found' | 'no_account' | 'account_not_enabled' | 'already_paid' | 'no_saved_card' }
  | { ok: false; reason: 'job_not_payable'; status: string };

export interface CreatePaymentOptions {
  /**
   * The new payment's id. Callers that may run twice for the same reason (an event consumer) pass an id
   * derived from that reason, so a retry after a crash reuses the provider's idempotency key and can
   * never charge the card twice. Defaults to a fresh UUIDv7.
   */
  paymentId?: string;
  /** Only charge a card saved at booking: with none, start nothing (the technician collects on site). */
  savedCardOnly?: boolean;
}

/**
 * Starts collecting payment for an installed job. Asking again while a payment is pending returns the
 * same payment and the same client secret: the provider call is idempotent on LUGSY's payment id.
 */
export async function createPayment(tx: Tx, gateway: PaymentGateway, jobId: string, options: CreatePaymentOptions = {}): Promise<CreatePaymentResult> {
  const facts = await jobPaymentFacts(tx, jobId);
  if (!facts) return { ok: false, reason: 'job_not_found' };
  if (facts.status === 'paid' || facts.status === 'closed') return { ok: false, reason: 'already_paid' };
  if (facts.status !== 'installed') return { ok: false, reason: 'job_not_payable', status: facts.status };
  const account = await getProviderAccount(tx);
  if (!account) return { ok: false, reason: 'no_account' };
  if (!account.chargesEnabled) return { ok: false, reason: 'account_not_enabled' };

  // Serialize payment creation for this job so two devices cannot start two payments at once.
  await lockFor(tx, 'job-payment', jobId);
  const live = await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where job_id = $1 and status = any($2::text[]) for update`, [jobId, LIVE]);
  const existing = live.rows[0];
  if (existing && existing.status !== 'pending') return { ok: false, reason: 'already_paid' };

  if (existing) {
    // A payment already started: hand back the same provider payment, however long ago it began.
    const clientSecret = await gateway.paymentSecret(existing.provider_ref, existing.account_ref ?? account.accountRef);
    const [payment] = await view(tx, [existing]);
    if (!payment) throw new Error('payment view failed');
    return { ok: true, payment, clientSecret, accountRef: existing.account_ref ?? account.accountRef };
  }

  // A card saved at booking is charged without the customer present. If it is declined, the same
  // provider payment stays open and the customer pays on site with another card.
  const saved = await savedCardForJob(tx, jobId, account.accountRef);
  if (!saved && options.savedCardOnly) return { ok: false, reason: 'no_saved_card' };
  const paymentId = options.paymentId ?? (await tx.query<{ id: string }>('select core.uuid_v7() as id')).rows[0]?.id ?? '';
  const orgId = (await tx.query<{ id: string }>('select (select core.current_org_id())::text as id')).rows[0]?.id ?? '';
  const created = await gateway.createPayment({
    paymentId, orgId, jobId, amountCents: facts.totalCents, currency: facts.currency, accountRef: account.accountRef,
    ...(saved ? { savedCard: { customerRef: saved.customerRef, paymentMethodRef: saved.paymentMethodRef } } : {}),
  });

  if (!existing) {
    try {
      await tx.query(
        `insert into money.payments (id, org_id, job_id, provider, provider_ref, status, amount_cents, currency, account_ref, card_setup_id, failure_code)
         values ($1, (select core.current_org_id()), $2, $3, $4, 'pending', $5, $6, $7, $8, $9)`,
        [paymentId, jobId, gateway.key, created.providerRef, facts.totalCents, facts.currency, account.accountRef, saved?.id ?? null, created.declineCode ?? null],
      );
    } catch (e) {
      // Another device started a payment for this job at the same moment; the database allowed one.
      if ((e as { code?: string; constraint?: string }).constraint === 'one_live_payment_per_job') return { ok: false, reason: 'already_paid' };
      throw e;
    }
    await emit(tx, 'payment.created', { type: 'payment', id: paymentId }, { paymentId, jobId, amountCents: facts.totalCents, currency: facts.currency });
  }
  const payment = (await view(tx, (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where id = $1`, [paymentId])).rows))[0];
  if (!payment) throw new Error('payment vanished after insert');
  return { ok: true, payment, clientSecret: created.clientSecret, accountRef: account.accountRef };
}

/**
 * The job's payment still waiting for the provider, in the terms a provider event names it. Used only
 * by the staging test-payment path, which finishes it as the provider's webhook would.
 */
export async function pendingPaymentForJob(tx: Tx, jobId: string) {
  const r = (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where job_id = $1 and status = 'pending'`, [jobId])).rows[0];
  return r ? { id: r.id, provider: r.provider, providerRef: r.provider_ref, amountCents: Number(r.amount_cents), currency: r.currency, accountRef: r.account_ref } : null;
}

/** One payment as the API shows it. */
export async function getPayment(tx: Tx, paymentId: string): Promise<Payment | null> {
  return (await view(tx, (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where id = $1`, [paymentId])).rows))[0] ?? null;
}

export async function listJobPayments(tx: Tx, jobId: string): Promise<Payment[]> {
  const { rows } = await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where job_id = $1 order by created_at, id`, [jobId]);
  return view(tx, rows);
}

// Provider events -----------------------------------------------------

export type ApplyResult =
  | 'applied'
  | 'duplicate'
  | 'already_applied'
  | 'ignored'
  | 'unknown_payment'
  | 'unknown_refund'
  | 'unknown_card_setup'
  | 'amount_mismatch'
  | 'account_mismatch'
  | 'out_of_order';

/** Results a person should look at: the webhook logs them loudly. */
export const NEEDS_ATTENTION: readonly ApplyResult[] = ['amount_mismatch', 'account_mismatch', 'out_of_order'];
/** Results that mean "not yet": the webhook rolls back and asks the provider to deliver again later. */
export const RETRY_LATER: readonly ApplyResult[] = ['unknown_payment', 'unknown_refund', 'unknown_card_setup'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An event from a different connected account than the payment was made on is never acted on. */
const wrongAccount = (eventAccount: string | null, paymentAccount: string | null) => Boolean(eventAccount) && Boolean(paymentAccount) && eventAccount !== paymentAccount;

/** Finds a refund by LUGSY's id (from the provider's metadata) or by the provider's reference, and locks it. */
async function lockRefund(tx: Tx, lugsyId: string | null, providerRef: string) {
  const byId = lugsyId && UUID.test(lugsyId) ? lugsyId : null;
  return (
    await tx.query<RefundRow & { account_ref: string | null }>(
      `select ${REFUND_COLUMNS.split(', ').map((c) => `r.${c}`).join(', ')}, p.account_ref
         from money.refunds r join money.payments p on p.org_id = r.org_id and p.id = r.payment_id
        where (r.id = $1::uuid or r.provider_ref = $2)
        order by (r.id = $1::uuid) desc nulls last
        limit 1
        for update of r`,
      [byId, providerRef],
    )
  ).rows[0];
}

/**
 * Acts on a verified provider event inside the organization it belongs to. Recording the event id and
 * acting on it share the transaction, so a failure leaves the event to be retried, and a repeat is
 * recognized and skipped.
 */
export async function applyProviderEvent(tx: Tx, provider: string, event: ProviderEvent): Promise<ApplyResult> {
  const recorded = await tx.query(
    `insert into money.provider_events (org_id, provider, event_id, kind)
     values ((select core.current_org_id()), $1, $2, $3) on conflict do nothing returning event_id`,
    [provider, event.eventId, event.kind],
  );
  if (recorded.rows.length === 0) return 'duplicate';

  switch (event.kind) {
    case 'ignored':
      return 'ignored';

    case 'card_saved':
    case 'card_setup_failed': {
      const r = await applyCardEvent(tx, provider, event);
      return r.result;
    }

    case 'payment_succeeded': {
      const p = (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where provider = $1 and provider_ref = $2 for update`, [provider, event.providerRef])).rows[0];
      if (!p) return 'unknown_payment';
      if (wrongAccount(event.accountRef, p.account_ref)) return 'account_mismatch';
      if (['captured', 'partially_refunded', 'refunded'].includes(p.status)) return 'already_applied';
      if (p.status !== 'pending' && p.status !== 'authorized') return 'out_of_order';
      if (event.amountCents !== Number(p.amount_cents) || event.currency !== p.currency) {
        // Never book an amount LUGSY did not ask for; leave it for a person.
        await tx.query("update money.payments set failure_code = 'amount_mismatch' where id = $1", [p.id]);
        return 'amount_mismatch';
      }
      const facts = await jobPaymentFacts(tx, p.job_id);
      if (!facts) return 'unknown_payment';
      if (facts.lines.reduce((sum, l) => sum + l.totalCents, 0) !== Number(p.amount_cents)) {
        // The job's lines no longer add up to what was charged: the books cannot be split honestly.
        await tx.query("update money.payments set failure_code = 'job_total_changed' where id = $1", [p.id]);
        return 'amount_mismatch';
      }
      await tx.query("update money.payments set status = 'captured', failure_code = null where id = $1", [p.id]);
      const ledgerTxnId = await postTransaction(tx, p.job_id, p.currency, captureEntries(facts.lines, Number(p.amount_cents)));
      await emit(tx, 'payment.captured', { type: 'payment', id: p.id }, { paymentId: p.id, jobId: p.job_id, amountCents: Number(p.amount_cents), currency: p.currency, ledgerTxnId });
      const paid = await markPaid(tx, p.job_id);
      if (paid === 'not_installed') console.warn(`[money] payment ${p.id} captured but job ${p.job_id} is not installed; mark it paid when it is`);
      return 'applied';
    }

    case 'payment_failed': {
      // A failed attempt is not the end of a payment: the customer can try another card on the same
      // payment, so it stays pending and keeps its client secret. Only the failure is recorded.
      const p = (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where provider = $1 and provider_ref = $2 for update`, [provider, event.providerRef])).rows[0];
      if (!p) return 'unknown_payment';
      if (wrongAccount(event.accountRef, p.account_ref)) return 'account_mismatch';
      if (p.status !== 'pending' && p.status !== 'authorized') return 'out_of_order';
      await tx.query('update money.payments set failure_code = $2 where id = $1', [p.id, event.failureCode ?? 'payment_failed']);
      await emit(tx, 'payment.failed', { type: 'payment', id: p.id }, { paymentId: p.id, jobId: p.job_id, failureCode: event.failureCode });
      return 'applied';
    }

    case 'refund_succeeded': {
      // Looked up by LUGSY's id too: the provider can report success before the worker that sent the
      // refund has committed its reference. The row lock makes this wait for that commit.
      const r = await lockRefund(tx, event.lugsyId, event.providerRef);
      if (!r) return 'unknown_refund';
      if (wrongAccount(event.accountRef, r.account_ref)) return 'account_mismatch';
      if (event.amountCents !== Number(r.amount_cents)) return 'amount_mismatch';
      if (r.status === 'failed') return 'out_of_order';
      if (!r.provider_ref) await tx.query('update money.refunds set provider_ref = $2 where id = $1', [r.id, event.providerRef]);
      return (await settleRefund(tx, r)) ? 'applied' : 'already_applied';
    }

    case 'refund_failed': {
      const r = await lockRefund(tx, event.lugsyId, event.providerRef);
      if (!r) return 'unknown_refund';
      if (wrongAccount(event.accountRef, r.account_ref)) return 'account_mismatch';
      if (r.status === 'failed') return 'already_applied';
      // A refund the books already show as returned that the provider now reports failed needs a person:
      // reversing the entry automatically could hide a real problem with the customer's money.
      if (r.status === 'succeeded') return 'out_of_order';
      await failRefund(tx, r, event.failureCode);
      return 'applied';
    }
  }
}

// Refunds -------------------------------------------------------------

export type RefundRequestResult =
  | { ok: true; payment: Payment }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_refundable'; status: string }
  | { ok: false; reason: 'exceeds_refundable'; availableCents: number };

/**
 * Records a refund request. A worker sends it to the provider (refund.requested), so a crash can never
 * leave money refunded without a record. Pending requests count against what is left to refund.
 */
export async function requestRefund(tx: Tx, principal: Principal, paymentId: string, body: z.output<typeof RequestRefundRequest>): Promise<RefundRequestResult> {
  const p = (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where id = $1 for update`, [paymentId])).rows[0];
  if (!p) return { ok: false, reason: 'not_found' };
  if (!['captured', 'partially_refunded'].includes(p.status)) return { ok: false, reason: 'not_refundable', status: p.status };
  const inFlight = await tx.query<{ cents: string }>("select coalesce(sum(amount_cents), 0) as cents from money.refunds where payment_id = $1 and status in ('requested', 'pending')", [paymentId]);
  const available = Number(p.amount_cents) - Number(p.refunded_cents) - Number(inFlight.rows[0]?.cents ?? 0);
  if (body.amountCents > available) return { ok: false, reason: 'exceeds_refundable', availableCents: available };
  const { rows } = await tx.query<{ id: string }>(
    `insert into money.refunds (org_id, payment_id, amount_cents, currency, reason, requested_by)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5) returning id`,
    [paymentId, body.amountCents, p.currency, body.reason, principal.userId],
  );
  const refundId = rows[0]?.id ?? '';
  await emit(tx, 'refund.requested', { type: 'refund', id: refundId }, { refundId, paymentId, jobId: p.job_id, amountCents: body.amountCents, currency: p.currency });
  const payment = (await view(tx, [p]))[0];
  if (!payment) throw new Error('payment vanished');
  return { ok: true, payment };
}

export type ProcessRefundResult = 'sent' | 'succeeded' | 'failed' | 'already_sent' | 'not_found';

/**
 * Sends a requested refund to the provider (the refund worker calls this). Idempotent: the provider
 * key is the refund id, and a refund already sent is left alone. A temporary provider error throws so
 * the worker retries; a permanent refusal marks the refund failed.
 */
export async function processRefund(tx: Tx, gateway: PaymentGateway, refundId: string): Promise<ProcessRefundResult> {
  const r = (await tx.query<RefundRow & { org_id: string }>(`select ${REFUND_COLUMNS}, org_id from money.refunds where id = $1 for update`, [refundId])).rows[0];
  if (!r) return 'not_found';
  if (r.status !== 'requested') return 'already_sent';
  const p = (await tx.query<PaymentRow>(`select ${PAYMENT_COLUMNS} from money.payments where id = $1`, [r.payment_id])).rows[0];
  if (!p || !p.account_ref) return 'not_found';
  let outcome: Awaited<ReturnType<PaymentGateway['refund']>>;
  try {
    outcome = await gateway.refund({ refundId, orgId: r.org_id, providerPaymentRef: p.provider_ref, amountCents: Number(r.amount_cents), accountRef: p.account_ref });
  } catch (e) {
    if (isPermanentProviderError(e)) {
      await failRefund(tx, r, e.code);
      return 'failed';
    }
    throw e;
  }
  await tx.query('update money.refunds set provider_ref = $2 where id = $1', [refundId, outcome.providerRef]);
  if (outcome.status === 'succeeded') {
    await settleRefund(tx, { ...r, provider_ref: outcome.providerRef });
    return 'succeeded';
  }
  if (outcome.status === 'failed') {
    await failRefund(tx, r, outcome.failureCode ?? 'refund_failed');
    return 'failed';
  }
  await tx.query("update money.refunds set status = 'pending' where id = $1", [refundId]);
  return 'sent';
}

/** Marks a refund succeeded once: updates the payment, posts the ledger, emits. False if it already was. */
async function settleRefund(tx: Tx, r: RefundRow): Promise<boolean> {
  const done = await tx.query("update money.refunds set status = 'succeeded' where id = $1 and status <> 'succeeded' returning id", [r.id]);
  if (done.rows.length === 0) return false;
  const p = (
    await tx.query<PaymentRow>(
      `update money.payments
          set refunded_cents = refunded_cents + $2,
              status = case when refunded_cents + $2 >= amount_cents then 'refunded' else 'partially_refunded' end
        where id = $1
        returning ${PAYMENT_COLUMNS}`,
      [r.payment_id, Number(r.amount_cents)],
    )
  ).rows[0];
  if (!p) throw new Error('refund without its payment');
  const ledgerTxnId = await postTransaction(tx, p.job_id, r.currency, refundEntries(Number(r.amount_cents)));
  await emit(tx, 'refund.succeeded', { type: 'refund', id: r.id }, { refundId: r.id, paymentId: p.id, jobId: p.job_id, amountCents: Number(r.amount_cents), ledgerTxnId });
  return true;
}

async function failRefund(tx: Tx, r: RefundRow, failureCode: string | null): Promise<void> {
  await tx.query("update money.refunds set status = 'failed', failure_code = $2 where id = $1", [r.id, failureCode]);
  const jobId = (await tx.query<{ job_id: string }>('select job_id from money.payments where id = $1', [r.payment_id])).rows[0]?.job_id ?? '';
  await emit(tx, 'refund.failed', { type: 'refund', id: r.id }, { refundId: r.id, paymentId: r.payment_id, jobId, failureCode });
}

// Ledger --------------------------------------------------------------

export async function ledgerForJob(tx: Tx, jobId: string) {
  const { rows } = await tx.query<{ txn_id: string; account: string; debit_cents: string; credit_cents: string; currency: string; memo: string | null; posted_at: Date }>(
    'select txn_id, account, debit_cents, credit_cents, currency, memo, posted_at from money.ledger_entries where job_id = $1 order by posted_at, id',
    [jobId],
  );
  const entries = rows.map((r) => ({
    txnId: r.txn_id,
    account: r.account,
    debitCents: Number(r.debit_cents),
    creditCents: Number(r.credit_cents),
    currency: r.currency,
    memo: r.memo,
    postedAt: r.posted_at.toISOString(),
  }));
  return { entries, totals: { debitCents: entries.reduce((s, e) => s + e.debitCents, 0), creditCents: entries.reduce((s, e) => s + e.creditCents, 0) } };
}
