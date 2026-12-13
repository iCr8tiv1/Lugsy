import { createTestPaymentsProvider } from './fake';
import { createStripeProvider } from './stripe';
import type { PaymentsProvider } from './types';

export interface PaymentsSettings {
  PAYMENTS_PROVIDER: 'stripe' | 'test';
  NODE_ENV: string;
  STRIPE_SECRET_KEY?: string | undefined;
  STRIPE_WEBHOOK_SECRET?: string | undefined;
  TEST_PAYMENTS_WEBHOOK_SECRET: string;
}

/**
 * The configured provider. Shared by the API (payments, webhooks) and the workers (refunds) so both
 * always talk to the same processor. The test provider never moves money and is refused in production.
 */
export function paymentsProviderFrom(s: PaymentsSettings): PaymentsProvider {
  if (s.PAYMENTS_PROVIDER === 'test') {
    if (s.NODE_ENV === 'production') throw new Error('The test payments provider cannot run in production; set PAYMENTS_PROVIDER=stripe');
    return createTestPaymentsProvider({ webhookSecret: s.TEST_PAYMENTS_WEBHOOK_SECRET }).provider;
  }
  if (!s.STRIPE_SECRET_KEY || !s.STRIPE_WEBHOOK_SECRET) throw new Error('PAYMENTS_PROVIDER=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  return createStripeProvider({ secretKey: s.STRIPE_SECRET_KEY, webhookSecret: s.STRIPE_WEBHOOK_SECRET });
}


/**
 * The provider plus, with the test provider only, a way for a staging booking page to finish a pretend
 * card form (ADR 0029). Real providers collect cards in their own forms, so this is null for them.
 */
export function paymentsFrom(s: PaymentsSettings): { provider: PaymentsProvider; completeTestCard: ((clientSecret: string, nowMs: number) => boolean) | null } {
  if (s.PAYMENTS_PROVIDER !== 'test') return { provider: paymentsProviderFrom(s), completeTestCard: null };
  if (s.NODE_ENV === 'production') throw new Error('The test payments provider cannot run in production; set PAYMENTS_PROVIDER=stripe');
  const test = createTestPaymentsProvider({ webhookSecret: s.TEST_PAYMENTS_WEBHOOK_SECRET });
  return {
    provider: test.provider,
    completeTestCard: (clientSecret, nowMs) => test.completeTestCard(clientSecret, nowMs),
  };
}
