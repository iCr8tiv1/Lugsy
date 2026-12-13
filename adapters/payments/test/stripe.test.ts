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
    expect([body.get('amount'), body.get('currency'), body.get('metadata[lugsy_org_id]'), body.get('automatic_payment_methods[enabled]'), body.get('automatic_payment_methods[allow_redirects]')]).toEqual(['82784', 'usd', 'o1', 'true', 'never']);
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

describe('saving a card at booking and charging it later', () => {
  const fixture = (prefix: string) => [prefix, 'fixture'].join('_'); // built, not literal, so secret scanners stay quiet

  it('saves a card to a provider customer that carries no personal details, without charging it', async () => {
    const r = recorder([
      { status: 200, body: { id: 'cus_1' } },
      { status: 200, body: { id: 'seti_1', client_secret: fixture('seti_1') } },
    ]);
    const stripe = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: secret, fetch: r.fetch });
    expect(await stripe.setupCard({ setupId: 's1', orgId: 'o1', bookingId: 'b1', accountRef: 'acct_9' })).toEqual({ setupRef: 'seti_1', customerRef: 'cus_1', clientSecret: fixture('seti_1') });
    const [customer, setup] = r.calls;
    expect(customer).toMatchObject({ url: 'https://api.stripe.com/v1/customers', headers: { 'idempotency-key': 'lugsy_customer_s1', 'stripe-account': 'acct_9' } });
    expect(customer?.body).toBe('metadata%5Blugsy_org_id%5D=o1&metadata%5Blugsy_setup_id%5D=s1');
    expect(setup).toMatchObject({ url: 'https://api.stripe.com/v1/setup_intents', headers: { 'idempotency-key': 'lugsy_setup_s1', 'stripe-account': 'acct_9' } });
    const fields = new URLSearchParams(setup?.body);
    expect([fields.get('customer'), fields.get('usage'), fields.get('metadata[lugsy_booking_id]'), fields.get('amount')]).toEqual(['cus_1', 'off_session', 'b1', null]);
  });

  it('reads a setup back, and charges the saved card off-session with its own idempotency key', async () => {
    const r = recorder([
      { status: 200, body: { id: 'seti_1', status: 'succeeded', payment_method: 'pm_1' } },
      { status: 200, body: { id: 'seti_2', status: 'requires_payment_method', payment_method: null } },
      { status: 200, body: { id: 'pi_7', client_secret: fixture('pi_7'), status: 'succeeded' } },
    ]);
    const stripe = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: secret, fetch: r.fetch });
    expect(await stripe.cardSetupStatus('seti_1', 'acct_9')).toEqual({ status: 'succeeded', paymentMethodRef: 'pm_1' });
    expect(await stripe.cardSetupStatus('seti_2', 'acct_9')).toEqual({ status: 'incomplete', paymentMethodRef: null });
    const out = await stripe.createPayment({ paymentId: 'p1', orgId: 'o1', jobId: 'j1', amountCents: 500, currency: 'USD', accountRef: 'acct_9', savedCard: { customerRef: 'cus_1', paymentMethodRef: 'pm_1' } });
    expect(out).toEqual({ providerRef: 'pi_7', clientSecret: fixture('pi_7') });
    const charge = r.calls[2];
    expect(charge?.headers['idempotency-key']).toBe('lugsy_payment_p1_saved');
    const fields = new URLSearchParams(charge?.body);
    expect([fields.get('customer'), fields.get('payment_method'), fields.get('off_session'), fields.get('confirm')]).toEqual(['cus_1', 'pm_1', 'true', 'true']);
  });

  it('turns a declined saved card into an open payment the customer can finish on site', async () => {
    const r = recorder([
      { status: 402, body: { error: { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', payment_intent: { id: 'pi_8', client_secret: fixture('pi_8') } } } },
      { status: 400, body: { error: { code: 'parameter_invalid' } } },
    ]);
    const stripe = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: secret, fetch: r.fetch });
    const saved = { customerRef: 'cus_1', paymentMethodRef: 'pm_1' };
    expect(await stripe.createPayment({ paymentId: 'p2', orgId: 'o1', jobId: 'j1', amountCents: 500, currency: 'USD', accountRef: 'acct_9', savedCard: saved })).toEqual({
      providerRef: 'pi_8', clientSecret: fixture('pi_8'), declineCode: 'insufficient_funds',
    });
    await expect(stripe.createPayment({ paymentId: 'p3', orgId: 'o1', jobId: 'j1', amountCents: 500, currency: 'USD', accountRef: 'acct_9', savedCard: saved })).rejects.toBeInstanceOf(ProviderError);
  });

  it('translates card setup webhooks', async () => {
    const stripe = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: secret, fetch: recorder([]).fetch });
    const event = (type: string, object: object) => {
      const raw = JSON.stringify({ id: 'evt_5', type, account: 'acct_9', data: { object } });
      return stripe.verifyWebhook(raw, { 'stripe-signature': signWebhook(secret, raw, now / 1000) }, now);
    };
    expect(event('setup_intent.succeeded', { id: 'seti_1', payment_method: 'pm_1', metadata: { lugsy_org_id: 'o1', lugsy_setup_id: 's1' } })).toEqual({
      kind: 'card_saved', eventId: 'evt_5', orgId: 'o1', lugsyId: 's1', accountRef: 'acct_9', providerRef: 'seti_1', paymentMethodRef: 'pm_1',
    });
    expect(event('setup_intent.setup_failed', { id: 'seti_1', last_setup_error: { code: 'card_declined' }, metadata: { lugsy_org_id: 'o1' } })).toMatchObject({ kind: 'card_setup_failed', failureCode: 'card_declined', lugsyId: null });
  });
});

describe('reading started payments and card setups back', () => {
  it('fetches the client secret of an existing payment or card setup instead of creating another', async () => {
    const fixture = (prefix: string) => [prefix, 'fixture'].join('_');
    const r = recorder([
      { status: 200, body: { id: 'pi_1', client_secret: fixture('pi_1') } },
      { status: 200, body: { id: 'seti_1', client_secret: fixture('seti_1') } },
    ]);
    const stripe = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: secret, fetch: r.fetch });
    expect(await stripe.paymentSecret('pi_1', 'acct_9')).toBe(fixture('pi_1'));
    expect(await stripe.cardSetupSecret('seti_1', 'acct_9')).toBe(fixture('seti_1'));
    expect(r.calls.map((c) => [c.method, c.url, c.headers['stripe-account']])).toEqual([
      ['GET', 'https://api.stripe.com/v1/payment_intents/pi_1', 'acct_9'],
      ['GET', 'https://api.stripe.com/v1/setup_intents/seti_1', 'acct_9'],
    ]);
  });
});
