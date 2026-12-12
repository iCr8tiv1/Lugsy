/**
 * The payment provider as the money module needs it. The payments adapter implements this; business
 * code never names the provider (rule 9).
 */
export interface PaymentGateway {
  readonly key: string;
  createPayment(input: {
    paymentId: string;
    orgId: string;
    jobId: string;
    amountCents: number;
    currency: string;
    accountRef: string;
    savedCard?: { customerRef: string; paymentMethodRef: string };
  }): Promise<{ providerRef: string; clientSecret: string; declineCode?: string | null }>;
  /** The client secret of a payment already created, so it can be finished on the provider's form. */
  paymentSecret(providerRef: string, accountRef: string): Promise<string>;
  setupCard(input: { setupId: string; orgId: string; bookingId: string; accountRef: string }): Promise<{ setupRef: string; customerRef: string; clientSecret: string }>;
  cardSetupSecret(setupRef: string, accountRef: string): Promise<string>;
  cardSetupStatus(setupRef: string, accountRef: string): Promise<{ status: 'succeeded' | 'processing' | 'incomplete' | 'canceled'; paymentMethodRef: string | null }>;
  refund(input: { refundId: string; orgId: string; providerPaymentRef: string; amountCents: number; accountRef: string }): Promise<{ providerRef: string; status: 'pending' | 'succeeded' | 'failed'; failureCode?: string }>;
  accountStatus(accountRef: string): Promise<{ exists: boolean; chargesEnabled: boolean }>;
}

/** A verified provider webhook, in the terms LUGSY acts on. */
export type ProviderEvent =
  | { kind: 'payment_succeeded'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; amountCents: number; currency: string }
  | { kind: 'payment_failed'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; failureCode: string | null }
  | { kind: 'refund_succeeded'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; amountCents: number }
  | { kind: 'refund_failed'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; failureCode: string | null }
  | { kind: 'card_saved'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; paymentMethodRef: string | null }
  | { kind: 'card_setup_failed'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; failureCode: string | null }
  | { kind: 'ignored'; eventId: string; type: string };

/** A refusal from the provider: 4xx means it will never work; anything else may on retry. */
export const isPermanentProviderError = (e: unknown): e is { status: number; code: string; message: string } =>
  typeof e === 'object' && e !== null && (e as { name?: string }).name === 'ProviderError' && typeof (e as { status?: unknown }).status === 'number' && (e as { status: number }).status >= 400 && (e as { status: number }).status < 500;
