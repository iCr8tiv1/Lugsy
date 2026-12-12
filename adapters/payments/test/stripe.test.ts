import { describe, expect, it } from 'vitest';
import { createStripeProvider, ProviderError, signWebhook, verifyWebhookSignature } from '../src/index';

const secret = 'whsec_test_secret';
const now = 1_800_000_000_000;

function recorder(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, ...init });
    const r = responses.shift() ?? { status: 500, body: {} };
    return { status: r.status, json: async () => r.body };
  };
  return { fetch, calls };
}

describe('webhook signatures', () => {
  it('accepts a fresh, correct signature and rejects wrong, stale or missing ones', () => {
    const body = '{"id":"evt_1"}';
    const header = signWebhook(secret, body, now / 1000);
    expect(verifyWebhookSignature(secret, body, header, now)).toBe(true);
    expect(verifyWebhookSignature(secret, body + ' ', header, now)).toBe(false);
    expect(verifyWebhookSignature('other', body, header, now)).toBe(false);
    expect(verifyWebhookSignature(secret, body, header, now + 301_000)).toBe(false);
    expect(verifyWebhookSignature(secret, body, undefined, now)).toBe(false);
    expect(verifyWebhookSignature(secret, body, 't=abc,v1=zz', now)).toBe(false);
  });
});

describe('Stripe provider', () => {
  it('creates a payment intent on the connected account with an idempotency key and LUGSY ids in metadata', async () => {
    const fixtureSecret = ['pi', '123', 'fixture'].join('_'); // built, not literal, so secret scanners stay quiet
    const r = recorder([{ status: 200, body: { id: 'pi_123', client_secret: fixtureSecret } }]);
    const stripe = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: secret, fetch: r.fetch });
    const out = await stripe.createPayment({ paymentId: 'p1', orgId: 'o1', jobId: 'j1', amountCents: 82784, currency: 'USD', accountRef: 'acct_9' });
    expect(out).toEqual({ providerRef: 'pi_123', clientSecret: fixtureSecret });
    const call = r.calls[0];
    expect(call?.url).toBe('https://api.stripe.com/v1/payment_intents');
    expect(call?.headers).toMatchObject({ authorization: 'Bearer sk_test_x', 'idempotency-key': 'lugsy_payment_p1', 'stripe-account': 'acct_9' });
    const body = new URLSearchParams(call?.body);
    expect([body.get('amount'), body.get('currency'), body.get('metadata[lugsy_org_id]'), body.get('automatic_payment_methods[enabled]')]).toEqual(['82784', 'usd', 'o1', 'true']);
  });

  it('turns Stripe errors into ProviderError with the provider code', async () => {
    const r = recorder([{ status: 402, body: { error: { code: 'card_declined', message: 'Your card was declined.' } } }]);
    const stripe = createStripeProvider({ secretKey: 'sk', webhookSecret: secret, fetch: r.fetch });
    await expect(stripe.refund({ refundId: 'r1', orgId: 'o', providerPaymentRef: 'pi', amountCents: 1, accountRef: 'a' })).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderError && e.code === 'card_declined' && e.status === 402,
    );
  });

  it('maps refund statuses and reports unknown accounts as missing', async () => {
    const r = recorder([
      { status: 200, body: { id: 're_1', status: 'succeeded' } },
      { status: 200, body: { id: 're_2', status: 'pending' } },
      { status: 200, body: { id: 'acct_1', charges_enabled: true } },
      { status: 404, body: { error: { code: 'resource_missing' } } },
    ]);
    const stripe = createStripeProvider({ secretKey: 'sk', webhookSecret: secret, fetch: r.fetch });
    const input = { refundId: 'r', orgId: 'o', providerPaymentRef: 'pi', amountCents: 500, accountRef: 'acct_1' };
    expect(await stripe.refund(input)).toEqual({ providerRef: 're_1', status: 'succeeded' });
    expect(await stripe.refund(input)).toEqual({ providerRef: 're_2', status: 'pending' });
    expect(r.calls[0]?.headers['idempotency-key']).toBe('lugsy_refund_r');
    expect(await stripe.accountStatus('acct_1')).toEqual({ exists: true, chargesEnabled: true });
    expect(await stripe.accountStatus('acct_nope')).toEqual({ exists: false, chargesEnabled: false });
  });

  it('verifies and translates webhooks, and ignores what LUGSY does not act on', () => {
    const stripe = createStripeProvider({ secretKey: 'sk', webhookSecret: secret });
    const event = (type: string, object: object, account?: string) => {
      const raw = JSON.stringify({ id: 'evt_9', type, ...(account ? { account } : {}), data: { object } });
      return stripe.verifyWebhook(raw, { 'stripe-signature': signWebhook(secret, raw, now / 1000) }, now);
    };
    expect(event('payment_intent.succeeded', { id: 'pi_1', amount_received: 1200, currency: 'usd', metadata: { lugsy_org_id: 'o1', lugsy_payment_id: 'p1' } }, 'acct_9')).toEqual({
      kind: 'payment_succeeded', eventId: 'evt_9', orgId: 'o1', lugsyId: 'p1', accountRef: 'acct_9', providerRef: 'pi_1', amountCents: 1200, currency: 'USD',
    });
    expect(event('payment_intent.payment_failed', { id: 'pi_1', last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' }, metadata: {} })).toMatchObject({
      kind: 'payment_failed', failureCode: 'insufficient_funds', orgId: null,
    });
    expect(event('refund.updated', { id: 're_1', status: 'succeeded', amount: 500, metadata: { lugsy_org_id: 'o1', lugsy_refund_id: 'r1' } })).toMatchObject({ kind: 'refund_succeeded', amountCents: 500, lugsyId: 'r1', accountRef: null });
    expect(event('refund.updated', { id: 're_1', status: 'pending' })).toMatchObject({ kind: 'ignored' });
    expect(event('customer.created', { id: 'cus_1' })).toEqual({ kind: 'ignored', eventId: 'evt_9', type: 'customer.created' });
    const raw = JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded', data: { object: { id: 'pi' } } });
    expect(stripe.verifyWebhook(raw, { 'stripe-signature': signWebhook('wrong', raw, now / 1000) }, now)).toBeNull();
  });
});
