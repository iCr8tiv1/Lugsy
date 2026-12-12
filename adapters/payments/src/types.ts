/**
 * What LUGSY needs from a card processor. Business code depends on the matching port in
 * @lugsy/money; this adapter package implements it. Card details never pass through LUGSY: the
 * client confirms the payment with the provider's own UI using `clientSecret`.
 */
export interface CreatePaymentInput {
  /** LUGSY's payment id. Sent as the provider idempotency key and in metadata. */
  paymentId: string;
  orgId: string;
  jobId: string;
  amountCents: number;
  currency: string;
  /** The organization's connected account at the provider; money settles there. */
  accountRef: string;
}

export interface CreatedPayment {
  providerRef: string;
  clientSecret: string;
}

export interface RefundInput {
  refundId: string;
  orgId: string;
  providerPaymentRef: string;
  amountCents: number;
  accountRef: string;
}

export type RefundOutcome = { providerRef: string; status: 'pending' | 'succeeded' | 'failed'; failureCode?: string };

export type AccountStatus = { exists: boolean; chargesEnabled: boolean };

/** A provider webhook, verified and translated into the few facts LUGSY acts on. */
export type ProviderEvent =
  | { kind: 'payment_succeeded'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; amountCents: number; currency: string }
  | { kind: 'payment_failed'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; failureCode: string | null }
  | { kind: 'refund_succeeded'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; amountCents: number }
  | { kind: 'refund_failed'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; failureCode: string | null }
  | { kind: 'ignored'; eventId: string; type: string };

export interface PaymentsProvider {
  /** Stable key stored with each payment, e.g. 'stripe'. */
  readonly key: string;
  createPayment(input: CreatePaymentInput): Promise<CreatedPayment>;
  refund(input: RefundInput): Promise<RefundOutcome>;
  accountStatus(accountRef: string): Promise<AccountStatus>;
  /** Null when the signature is missing, wrong, or too old. Never throws for a bad request. */
  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>, nowMs: number): ProviderEvent | null;
}
