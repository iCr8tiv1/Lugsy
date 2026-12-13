import { z } from 'zod';
import { CurrencyCode } from '../money';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const timestamp = z.iso.datetime();
const version = z.number().int().positive();

export const PaymentStatus = z.enum(['pending', 'authorized', 'captured', 'partially_refunded', 'refunded', 'failed', 'voided']);
export const RefundReason = z.enum(['customer_request', 'duplicate', 'service_issue', 'wrong_tire', 'other']);

export const Refund = z.object({
  id,
  amountCents: z.number().int().positive(),
  status: z.enum(['requested', 'pending', 'succeeded', 'failed']),
  reason: RefundReason,
  failureCode: z.string().nullable(),
  createdAt: timestamp,
});

export const Payment = z.object({
  id,
  jobId: id,
  status: PaymentStatus,
  amountCents: z.number().int().nonnegative(),
  refundedCents: z.number().int().nonnegative(),
  currency: CurrencyCode,
  provider: z.string(),
  failureCode: z.string().nullable(),
  /** Charged to the card the customer saved when booking, without them present. */
  savedCard: z.boolean(),
  refunds: z.array(Refund),
  version,
  createdAt: timestamp,
});
export type Payment = z.infer<typeof Payment>;

export const CreatePaymentResponse = z.object({
  payment: Payment,
  /**
   * Hand this to the provider's payment UI in the app to collect the card. LUGSY never sees card
   * details. Returned once; the payment is captured when the provider confirms it.
   */
  clientSecret: z.string(),
  /** The provider's publishable key for its card form; null for the test provider, which has no form. */
  publicKey: z.string().nullable(),
  /** The organization's account at the provider, which the card form takes payment into; null for the test provider. */
  account: z.string().nullable(),
});
export type CreatePaymentResponse = z.infer<typeof CreatePaymentResponse>;

export const PaymentAccount = z.object({
  provider: z.string(),
  accountRef: z.string(),
  chargesEnabled: z.boolean(),
  updatedAt: timestamp,
});
export const SetPaymentAccountRequest = z.object({
  /** The organization's connected account at the payment provider, e.g. acct_1Nv0FGQ9RKHgCVdK. */
  accountRef: z.string().regex(/^[A-Za-z0-9_]{3,64}$/, 'Letters, digits and underscores only'),
});

export const RequestRefundRequest = z.object({ amountCents: z.number().int().positive(), reason: RefundReason });

export const LedgerEntry = z.object({
  txnId: id,
  account: z.string(),
  debitCents: z.number().int().nonnegative(),
  creditCents: z.number().int().nonnegative(),
  currency: CurrencyCode,
  memo: z.string().nullable(),
  postedAt: timestamp,
});
export const JobLedger = z.object({
  entries: z.array(LedgerEntry),
  /** Debits and credits are always equal; shown so a reader can check. */
  totals: z.object({ debitCents: z.number().int(), creditCents: z.number().int() }),
});

const JobParams = z.object({ jobId: id });

export const getPaymentAccount = defineEndpoint({
  operationId: 'getPaymentAccount',
  method: 'GET',
  path: '/v1/payments/account',
  summary: 'The organization’s connected account at the payment provider',
  tags: ['payments'],
  permission: 'org.manage',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: PaymentAccount },
});

export const setPaymentAccount = defineEndpoint({
  operationId: 'setPaymentAccount',
  method: 'PUT',
  path: '/v1/payments/account',
  summary: 'Connect the organization’s payment provider account. Checked with the provider before saving.',
  tags: ['payments'],
  permission: 'org.manage',
  feature: null,
  sideEffects: true,
  request: { body: SetPaymentAccountRequest },
  response: { status: 200, body: PaymentAccount },
});

export const createJobPayment = defineEndpoint({
  operationId: 'createJobPayment',
  method: 'POST',
  path: '/v1/jobs/{jobId}/payments',
  summary: 'Start collecting payment for an installed job. The job becomes paid when the provider confirms.',
  tags: ['payments'],
  permission: 'money.capture',
  feature: null,
  sideEffects: true,
  request: { params: JobParams },
  response: { status: 201, body: CreatePaymentResponse },
});

export const listJobPayments = defineEndpoint({
  operationId: 'listJobPayments',
  method: 'GET',
  path: '/v1/jobs/{jobId}/payments',
  summary: 'Payments and refunds for a job',
  tags: ['payments'],
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { params: JobParams },
  response: { status: 200, body: z.object({ items: z.array(Payment) }) },
});

export const requestRefund = defineEndpoint({
  operationId: 'requestRefund',
  method: 'POST',
  path: '/v1/payments/{paymentId}/refunds',
  summary: 'Refund part or all of a captured payment. Sent to the provider by a background worker; final when the provider confirms.',
  tags: ['payments'],
  permission: 'money.refund',
  feature: null,
  sideEffects: true,
  request: { params: z.object({ paymentId: id }), body: RequestRefundRequest },
  response: { status: 202, body: Payment },
});

export const getJobLedger = defineEndpoint({
  operationId: 'getJobLedger',
  method: 'GET',
  path: '/v1/jobs/{jobId}/ledger',
  summary: 'Every ledger line posted for a job',
  tags: ['payments'],
  permission: 'money.read',
  feature: null,
  sideEffects: false,
  request: { params: JobParams },
  response: { status: 200, body: JobLedger },
});

export const CompleteTestPaymentRequest = z.object({
  /** What the pretend card does: pay, or be declined so the decline path can be tried. */
  outcome: z.enum(['succeeded', 'declined']).default('succeeded'),
});

export const completeTestPayment = defineEndpoint({
  operationId: 'completeTestPayment',
  method: 'POST',
  path: '/v1/jobs/{jobId}/payments/test-complete',
  summary: 'Staging only: finish the job\'s pending payment with a pretend card (test payment provider only)',
  tags: ['payments'],
  permission: 'money.capture',
  feature: null,
  sideEffects: true,
  request: { params: JobParams, body: CompleteTestPaymentRequest },
  response: { status: 200, body: Payment },
});
