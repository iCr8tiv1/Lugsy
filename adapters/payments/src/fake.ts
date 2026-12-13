import { randomUUID } from 'node:crypto';
import { sign, verify } from './signature';
import { parseStripeEvent } from './stripe';
import type { CardSetupState, PaymentsProvider, RefundOutcome } from './types';

/**
 * A stand-in provider for development and tests. It answers like Stripe (same webhook signing and
 * event shapes, parsed by the same code), keeps everything in memory, and never moves money.
 */
export function createTestPaymentsProvider(options: { webhookSecret: string; refundOutcome?: RefundOutcome['status'] }) {
  const accounts = new Map<string, boolean>([['acct_test_enabled', true], ['acct_test_restricted', false]]);
  const payments = new Map<string, { paymentId: string; orgId: string; amountCents: number; currency: string; accountRef: string }>();
  const refunds = new Map<string, { refundId: string; orgId: string; amountCents: number; accountRef: string }>();
  const setups = new Map<string, { setupId: string; orgId: string; bookingId: string; accountRef: string; customerRef: string; status: CardSetupState['status']; paymentMethodRef: string | null }>();
  let savedCardOutcome: 'succeeded' | 'declined' = 'succeeded';
  let refundOutcome = options.refundOutcome ?? 'pending';
  let refundCalls = 0;

  const provider: PaymentsProvider = {
    key: 'test',
    async createPayment(input) {
      const providerRef = `test_pi_${input.paymentId.replace(/-/g, '')}${input.savedCard ? '_saved' : ''}`; // same payment → same ref, like an idempotency key
      payments.set(providerRef, { paymentId: input.paymentId, orgId: input.orgId, amountCents: input.amountCents, currency: input.currency, accountRef: input.accountRef });
      const clientSecret = `${providerRef}_secret_test`;
      if (input.savedCard) {
        // A card this provider saved, here or in another process (the API saves cards, the workers charge
        // them): its references carry the test prefixes. Anything else is unknown, as at a real provider.
        const known =
          [...setups.values()].some((x) => x.customerRef === input.savedCard?.customerRef && x.paymentMethodRef === input.savedCard?.paymentMethodRef) ||
          (input.savedCard.customerRef.startsWith('test_cus_') && input.savedCard.paymentMethodRef.startsWith('test_pm_'));
        if (!known || savedCardOutcome === 'declined') return { providerRef, clientSecret, declineCode: known ? 'card_declined' : 'payment_method_unknown' };
      }
      return { providerRef, clientSecret };
    },
    async paymentSecret(providerRef) {
      // Payments started by another process (the workers charge saved cards) are known by their prefix.
      if (!payments.has(providerRef) && !providerRef.startsWith('test_pi_')) throw Object.assign(new Error('No such payment intent'), { name: 'ProviderError', status: 404, code: 'resource_missing' });
      return `${providerRef}_secret_test`;
    },
    async setupCard(input) {
      const id = input.setupId.replace(/-/g, '');
      const setupRef = `test_seti_${id}`;
      const existing = setups.get(setupRef);
      const customerRef = existing?.customerRef ?? `test_cus_${id}`;
      if (!existing) setups.set(setupRef, { setupId: input.setupId, orgId: input.orgId, bookingId: input.bookingId, accountRef: input.accountRef, customerRef, status: 'incomplete', paymentMethodRef: null });
      return { setupRef, customerRef, clientSecret: `${setupRef}_secret_test` };
    },
    async cardSetupSecret(setupRef) {
      if (!setups.has(setupRef)) throw Object.assign(new Error('No such setup intent'), { name: 'ProviderError', status: 404, code: 'resource_missing' });
      return `${setupRef}_secret_test`;
    },
    async cardSetupStatus(setupRef) {
      const x = setups.get(setupRef);
      if (!x) throw Object.assign(new Error('No such setup intent'), { name: 'ProviderError', status: 404, code: 'resource_missing' });
      return { status: x.status, paymentMethodRef: x.paymentMethodRef };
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

  const test = {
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
    /**
     * What a staging booking page's pretend card form does: saves a card for the setup behind this client
     * secret, as if the customer had typed one into the provider's form. False for an unknown secret.
     */
    completeTestCard(clientSecret: string, nowMs: number): boolean {
      const setupRef = /^(.+)_secret_test$/.exec(clientSecret)?.[1];
      if (!setupRef || !setups.has(setupRef)) return false;
      test.completeSetup(setupRef, 'succeeded', nowMs);
      return true;
    },
    /** Simulates the customer finishing the card form: updates the provider's state and returns the signed webhook. */
    completeSetup(setupRef: string, outcome: 'succeeded' | 'failed', nowMs: number) {
      const x = setups.get(setupRef);
      if (x) {
        x.status = outcome === 'succeeded' ? 'succeeded' : 'incomplete';
        x.paymentMethodRef = outcome === 'succeeded' ? `test_pm_${x.setupId.replace(/-/g, '')}` : null;
      }
      const object = {
        id: setupRef,
        payment_method: x?.paymentMethodRef ?? null,
        metadata: { lugsy_org_id: x?.orgId, lugsy_setup_id: x?.setupId, lugsy_booking_id: x?.bookingId },
        ...(outcome === 'failed' ? { last_setup_error: { code: 'card_declined', decline_code: 'do_not_honor' } } : {}),
      };
      return webhook(outcome === 'succeeded' ? 'setup_intent.succeeded' : 'setup_intent.setup_failed', object, nowMs, x?.accountRef);
    },
    /** Whether the next charge of a saved card goes through or is declined. */
    setSavedCardOutcome(outcome: 'succeeded' | 'declined') {
      savedCardOutcome = outcome;
    },
    setRefundOutcome(outcome: RefundOutcome['status']) {
      refundOutcome = outcome;
    },
    refundCalls: () => refundCalls,
  };
  return test;
}
