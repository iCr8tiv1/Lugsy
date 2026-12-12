import { randomUUID } from 'node:crypto';
import { sign, verify } from './signature';
import { parseStripeEvent } from './stripe';
import type { PaymentsProvider, RefundOutcome } from './types';

/**
 * A stand-in provider for development and tests. It answers like Stripe (same webhook signing and
 * event shapes, parsed by the same code), keeps everything in memory, and never moves money.
 */
export function createTestPaymentsProvider(options: { webhookSecret: string; refundOutcome?: RefundOutcome['status'] }) {
  const accounts = new Map<string, boolean>([['acct_test_enabled', true], ['acct_test_restricted', false]]);
  const payments = new Map<string, { paymentId: string; orgId: string; amountCents: number; currency: string; accountRef: string }>();
  const refunds = new Map<string, { refundId: string; orgId: string; amountCents: number; accountRef: string }>();
  let refundOutcome = options.refundOutcome ?? 'pending';
  let refundCalls = 0;

  const provider: PaymentsProvider = {
    key: 'test',
    async createPayment(input) {
      const providerRef = `test_pi_${input.paymentId.replace(/-/g, '')}`; // same payment → same ref, like an idempotency key
      payments.set(providerRef, { paymentId: input.paymentId, orgId: input.orgId, amountCents: input.amountCents, currency: input.currency, accountRef: input.accountRef });
      return { providerRef, clientSecret: `${providerRef}_secret_test` };
    },
    async refund(input) {
      refundCalls += 1;
      const providerRef = `test_re_${input.refundId.replace(/-/g, '')}`;
      refunds.set(providerRef, { refundId: input.refundId, orgId: input.orgId, amountCents: input.amountCents, accountRef: input.accountRef });
      return refundOutcome === 'failed' ? { providerRef, status: 'failed', failureCode: 'charge_disputed' } : { providerRef, status: refundOutcome };
    },
    async accountStatus(accountRef) {
      const enabled = accounts.get(accountRef);
      return { exists: enabled !== undefined, chargesEnabled: enabled === true };
    },
    verifyWebhook(rawBody, headers, nowMs) {
      if (!verify(options.webhookSecret, rawBody, headers['stripe-signature'], nowMs)) return null;
      return parseStripeEvent(rawBody);
    },
  };

  const webhook = (type: string, object: Record<string, unknown>, nowMs: number, account?: string) => {
    const rawBody = JSON.stringify({ id: `evt_test_${randomUUID().replace(/-/g, '')}`, type, ...(account ? { account } : {}), data: { object } });
    return { rawBody, headers: { 'stripe-signature': sign(options.webhookSecret, rawBody, Math.floor(nowMs / 1000)) } };
  };

  return {
    provider,
    /** Simulates the customer completing (or failing) payment: returns the signed webhook to deliver. */
    paymentWebhook(providerRef: string, outcome: 'succeeded' | 'failed', nowMs: number, override: { amountCents?: number; eventId?: string; account?: string } = {}) {
      const p = payments.get(providerRef);
      const object = {
        id: providerRef,
        amount_received: override.amountCents ?? p?.amountCents ?? 0,
        currency: (p?.currency ?? 'usd').toLowerCase(),
        metadata: { lugsy_org_id: p?.orgId, lugsy_payment_id: p?.paymentId },
        ...(outcome === 'failed' ? { last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' } } : {}),
      };
      const hook = webhook(outcome === 'succeeded' ? 'payment_intent.succeeded' : 'payment_intent.payment_failed', object, nowMs, override.account ?? p?.accountRef);
      if (override.eventId) {
        const body = JSON.stringify({ ...(JSON.parse(hook.rawBody) as object), id: override.eventId });
        return { rawBody: body, headers: { 'stripe-signature': sign(options.webhookSecret, body, Math.floor(nowMs / 1000)) } };
      }
      return hook;
    },
    refundWebhook(providerRef: string, outcome: 'succeeded' | 'failed', nowMs: number) {
      const r = refunds.get(providerRef);
      return webhook('refund.updated', { id: providerRef, amount: r?.amountCents ?? 0, status: outcome, metadata: { lugsy_org_id: r?.orgId, lugsy_refund_id: r?.refundId } }, nowMs, r?.accountRef);
    },
    setRefundOutcome(outcome: RefundOutcome['status']) {
      refundOutcome = outcome;
    },
    refundCalls: () => refundCalls,
  };
}
