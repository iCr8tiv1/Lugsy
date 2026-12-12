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
  /** A card the customer saved when booking: the provider charges it without the customer present. */
  savedCard?: { customerRef: string; paymentMethodRef: string };
}

export interface CreatedPayment {
  providerRef: string;
  /** Lets the customer complete or retry the payment on the provider's own form. */
  clientSecret: string;
  /** Set when a saved card was tried and declined; the payment stays open for another card. */
  declineCode?: string | null;
}

/** Saving a card for a later charge, without charging it now. */
export interface SetupCardInput {
  /** LUGSY's card setup id: the provider idempotency key and metadata. */
  setupId: string;
  orgId: string;
  bookingId: string;
  accountRef: string;
}

export interface CardSetup {
  /** The provider's setup reference (a Stripe SetupIntent). */
  setupRef: string;
  /** The provider's customer the card is saved to. Holds no personal details: LUGSY sends none. */
  customerRef: string;
  clientSecret: string;
}

export type CardSetupState = {
  status: 'succeeded' | 'processing' | 'incomplete' | 'canceled';
  paymentMethodRef: string | null;
};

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
  | { kind: 'card_saved'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; paymentMethodRef: string | null }
  | { kind: 'card_setup_failed'; eventId: string; orgId: string | null; lugsyId: string | null; accountRef: string | null; providerRef: string; failureCode: string | null }
  | { kind: 'ignored'; eventId: string; type: string };

export interface PaymentsProvider {
  /** Stable key stored with each payment, e.g. 'stripe'. */
  readonly key: string;
  createPayment(input: CreatePaymentInput): Promise<CreatedPayment>;
  refund(input: RefundInput): Promise<RefundOutcome>;
  accountStatus(accountRef: string): Promise<AccountStatus>;
  /** The client secret of an existing payment: provider idempotency keys expire, payments do not. */
  paymentSecret(providerRef: string, accountRef: string): Promise<string>;
  setupCard(input: SetupCardInput): Promise<CardSetup>;
  cardSetupStatus(setupRef: string, accountRef: string): Promise<CardSetupState>;
  /** The client secret of a card setup already started. */
  cardSetupSecret(setupRef: string, accountRef: string): Promise<string>;
  /** Null when the signature is missing, wrong, or too old. Never throws for a bad request. */
  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>, nowMs: number): ProviderEvent | null;
}
