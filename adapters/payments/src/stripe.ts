import { verify } from './signature';
import type { AccountStatus, CardSetup, CardSetupState, CreatedPayment, CreatePaymentInput, PaymentsProvider, ProviderEvent, RefundInput, RefundOutcome, SetupCardInput } from './types';

/** A refusal from the provider (bad request, declined, auth). `code` is the provider's error code. */
export class ProviderError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ProviderError';
  }
}

type Fetch = (input: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface StripeOptions {
  secretKey: string;
  webhookSecret: string;
  /** Defaults to global fetch; tests pass a fake. */
  fetch?: Fetch;
  baseUrl?: string;
}

const form = (fields: Record<string, string | number>) =>
  Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : NaN);

/**
 * Translates a Stripe event (already signature-checked) into what LUGSY acts on. Shared with the test
 * provider so tests exercise the same parsing.
 */
export function parseStripeEvent(raw: string): ProviderEvent | null {
  let e: { id?: unknown; type?: unknown; account?: unknown; data?: { object?: Obj } };
  try {
    e = JSON.parse(raw) as typeof e;
  } catch {
    return null;
  }
  const eventId = str(e.id);
  const type = str(e.type);
  const o = e.data?.object;
  if (!eventId || !type || !o) return null;
  const metadata = (o.metadata ?? {}) as Obj;
  const orgId = str(metadata.lugsy_org_id);
  // Connect events name the connected account they happened on; LUGSY checks it against the payment's.
  const accountRef = str(e.account);
  const ref = str(o.id);
  if (!ref) return { kind: 'ignored', eventId, type };
  switch (type) {
    case 'payment_intent.succeeded':
      return { kind: 'payment_succeeded', eventId, orgId, lugsyId: str(metadata.lugsy_payment_id), accountRef, providerRef: ref, amountCents: num(o.amount_received), currency: String(o.currency ?? '').toUpperCase() };
    case 'payment_intent.payment_failed': {
      const err = (o.last_payment_error ?? {}) as Obj;
      return { kind: 'payment_failed', eventId, orgId, lugsyId: str(metadata.lugsy_payment_id), accountRef, providerRef: ref, failureCode: str(err.decline_code) ?? str(err.code) };
    }
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed': {
      const status = str(o.status);
      if (status === 'succeeded') return { kind: 'refund_succeeded', eventId, orgId, lugsyId: str(metadata.lugsy_refund_id), accountRef, providerRef: ref, amountCents: num(o.amount) };
      if (status === 'failed' || status === 'canceled') return { kind: 'refund_failed', eventId, orgId, lugsyId: str(metadata.lugsy_refund_id), accountRef, providerRef: ref, failureCode: str(o.failure_reason) };
      return { kind: 'ignored', eventId, type };
    }
    case 'setup_intent.succeeded':
      return { kind: 'card_saved', eventId, orgId, lugsyId: str(metadata.lugsy_setup_id), accountRef, providerRef: ref, paymentMethodRef: str(o.payment_method) };
    case 'setup_intent.setup_failed': {
      const err = (o.last_setup_error ?? {}) as Obj;
      return { kind: 'card_setup_failed', eventId, orgId, lugsyId: str(metadata.lugsy_setup_id), accountRef, providerRef: ref, failureCode: str(err.decline_code) ?? str(err.code) };
    }
    default:
      return { kind: 'ignored', eventId, type };
  }
}

/**
 * Stripe over its REST API. Charges are direct charges on the organization's connected account
 * (Stripe Connect, ADR 0012), so money settles with the organization, not with LUGSY.
 */
function created(pi: Obj, declineCode: string | null): CreatedPayment {
  const providerRef = str(pi.id);
  const clientSecret = str(pi.client_secret);
  if (!providerRef || !clientSecret) throw new ProviderError(502, 'malformed_response', 'Stripe returned no payment intent id or client secret');
  return declineCode ? { providerRef, clientSecret, declineCode } : { providerRef, clientSecret };
}

export function createStripeProvider(options: StripeOptions): PaymentsProvider {
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const base = options.baseUrl ?? 'https://api.stripe.com';

  async function call(method: 'GET' | 'POST', path: string, opts: { body?: Record<string, string | number>; idempotencyKey?: string; account?: string } = {}): Promise<Obj> {
    const headers: Record<string, string> = { authorization: `Bearer ${options.secretKey}`, 'stripe-version': '2024-06-20' };
    if (opts.body) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;
    if (opts.account) headers['stripe-account'] = opts.account;
    const res = await doFetch(`${base}${path}`, { method, headers, ...(opts.body ? { body: form(opts.body) } : {}) });
    const json = (await res.json().catch(() => ({}))) as Obj;
    if (res.status >= 400) {
      const err = (json.error ?? {}) as Obj;
      throw new ProviderError(res.status, str(err.code) ?? str(err.type) ?? 'provider_error', str(err.message) ?? `Stripe answered ${res.status}`, err);
    }
    return json;
  }

  return {
    key: 'stripe',

    async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
      const metadata = {
        'metadata[lugsy_payment_id]': input.paymentId,
        'metadata[lugsy_org_id]': input.orgId,
        'metadata[lugsy_job_id]': input.jobId,
      };
      if (input.savedCard) {
        // Charge the card saved at booking, with the customer not present. A decline answers 402 with
        // the payment intent attached; it stays open, so the customer can pay on site with its secret.
        try {
          const pi = await call('POST', '/v1/payment_intents', {
            idempotencyKey: `lugsy_payment_${input.paymentId}_saved`,
            account: input.accountRef,
            body: {
              amount: input.amountCents,
              currency: input.currency.toLowerCase(),
              customer: input.savedCard.customerRef,
              payment_method: input.savedCard.paymentMethodRef,
              off_session: 'true',
              confirm: 'true',
              'automatic_payment_methods[enabled]': 'true',
              'automatic_payment_methods[allow_redirects]': 'never',
              ...metadata,
            },
          });
          return created(pi, null);
        } catch (e) {
          const pi = e instanceof ProviderError ? (e.detail.payment_intent as Obj | undefined) : undefined;
          if (e instanceof ProviderError && e.status === 402 && pi) return created(pi, str(e.detail.decline_code) ?? e.code);
          throw e;
        }
      }
      // Paid on site in the technician app's card form (ADR 0031). No redirect-based methods: a redirect
      // would take the phone away from the app in the middle of the job.
      const pi = await call('POST', '/v1/payment_intents', {
        idempotencyKey: `lugsy_payment_${input.paymentId}`,
        account: input.accountRef,
        body: { amount: input.amountCents, currency: input.currency.toLowerCase(), 'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never', ...metadata },
      });
      return created(pi, null);
    },

    async paymentSecret(providerRef: string, accountRef: string): Promise<string> {
      const pi = await call('GET', `/v1/payment_intents/${encodeURIComponent(providerRef)}`, { account: accountRef });
      return created(pi, null).clientSecret;
    },

    async setupCard(input: SetupCardInput): Promise<CardSetup> {
      // The provider's customer carries no name, email or phone: LUGSY keeps those, under its own erasure rules.
      const customer = await call('POST', '/v1/customers', {
        idempotencyKey: `lugsy_customer_${input.setupId}`,
        account: input.accountRef,
        body: { 'metadata[lugsy_org_id]': input.orgId, 'metadata[lugsy_setup_id]': input.setupId },
      });
      const customerRef = str(customer.id);
      if (!customerRef) throw new ProviderError(502, 'malformed_response', 'Stripe returned no customer id');
      const si = await call('POST', '/v1/setup_intents', {
        idempotencyKey: `lugsy_setup_${input.setupId}`,
        account: input.accountRef,
        body: {
          customer: customerRef,
          usage: 'off_session',
          'automatic_payment_methods[enabled]': 'true',
          'automatic_payment_methods[allow_redirects]': 'never',
          'metadata[lugsy_setup_id]': input.setupId,
          'metadata[lugsy_org_id]': input.orgId,
          'metadata[lugsy_booking_id]': input.bookingId,
        },
      });
      const setupRef = str(si.id);
      const clientSecret = str(si.client_secret);
      if (!setupRef || !clientSecret) throw new ProviderError(502, 'malformed_response', 'Stripe returned no setup intent id or client secret');
      return { setupRef, customerRef, clientSecret };
    },

    async cardSetupSecret(setupRef: string, accountRef: string): Promise<string> {
      const si = await call('GET', `/v1/setup_intents/${encodeURIComponent(setupRef)}`, { account: accountRef });
      const secret = str(si.client_secret);
      if (!secret) throw new ProviderError(502, 'malformed_response', 'Stripe returned no setup intent client secret');
      return secret;
    },

    async cardSetupStatus(setupRef: string, accountRef: string): Promise<CardSetupState> {
      const si = await call('GET', `/v1/setup_intents/${encodeURIComponent(setupRef)}`, { account: accountRef });
      const status = str(si.status);
      const paymentMethodRef = str(si.payment_method);
      if (status === 'succeeded') return { status: 'succeeded', paymentMethodRef };
      if (status === 'processing') return { status: 'processing', paymentMethodRef };
      if (status === 'canceled') return { status: 'canceled', paymentMethodRef: null };
      return { status: 'incomplete', paymentMethodRef: null };
    },

    async refund(input: RefundInput): Promise<RefundOutcome> {
      const r = await call('POST', '/v1/refunds', {
        idempotencyKey: `lugsy_refund_${input.refundId}`,
        account: input.accountRef,
        body: {
          payment_intent: input.providerPaymentRef,
          amount: input.amountCents,
          'metadata[lugsy_refund_id]': input.refundId,
          'metadata[lugsy_org_id]': input.orgId,
        },
      });
      const providerRef = str(r.id);
      if (!providerRef) throw new ProviderError(502, 'malformed_response', 'Stripe returned no refund id');
      const status = str(r.status);
      if (status === 'succeeded') return { providerRef, status: 'succeeded' };
      if (status === 'failed' || status === 'canceled') return { providerRef, status: 'failed', failureCode: str(r.failure_reason) ?? 'refund_failed' };
      return { providerRef, status: 'pending' };
    },

    async accountStatus(accountRef: string): Promise<AccountStatus> {
      try {
        const a = await call('GET', `/v1/accounts/${encodeURIComponent(accountRef)}`);
        return { exists: true, chargesEnabled: a.charges_enabled === true };
      } catch (e) {
        if (e instanceof ProviderError && (e.status === 404 || e.status === 403)) return { exists: false, chargesEnabled: false };
        throw e;
      }
    },

    verifyWebhook(rawBody, headers, nowMs) {
      if (!verify(options.webhookSecret, rawBody, headers['stripe-signature'], nowMs)) return null;
      return parseStripeEvent(rawBody);
    },
  };
}
