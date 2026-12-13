import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { endpoints, problem } from '@lugsy/contracts';
import { isUuid } from '@lugsy/core';
import { jobPaymentFacts } from '@lugsy/jobs';
import { NEEDS_ATTENTION, RETRY_LATER, applyProviderEvent, cardSetupByRef, type ApplyResult, createPayment, getPayment, getProviderAccount, ledgerForJob, listJobPayments, pendingPaymentForJob, requestRefund, setProviderAccount } from '@lugsy/money';
import type { Tx } from '@lugsy/core';
import type { ApiDeps } from '../deps';
import { confirmFromWebhook, lockBookingOfCard } from '../online-booking/flow';
import { ApiError } from '../errors';
import type { createRouter } from '../router';
import { tracer, webhookCount } from '../telemetry';
import { SpanStatusCode } from '@opentelemetry/api';

/** A refusal from the provider becomes 502 with its code, never a stack trace. */
async function viaProvider<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if ((e as { name?: string }).name === 'ProviderError') {
      const err = e as { code: string; message: string };
      throw new ApiError(502, 'payment.provider_error', 'The payment provider refused the request', `${err.code}: ${err.message}`);
    }
    throw e;
  }
}

/** Thrown inside the webhook's transaction to roll it back when an event cannot be placed yet. */
class RetryLater extends Error {
  constructor(readonly result: ApplyResult) {
    super(result);
  }
}

/** Another organization's job reads exactly like a missing one. */
async function requireJob(tx: Tx, jobId: string): Promise<void> {
  if (!(await jobPaymentFacts(tx, jobId))) throw new ApiError(404, 'job.not_found', 'Job not found');
}

/** Payments: account, collecting payment, refunds, ledger. */
export function paymentRoutes(route: ReturnType<typeof createRouter>, deps: ApiDeps): void {
  route(endpoints.getPaymentAccount, async (_input, ctx) => {
    const account = await getProviderAccount(ctx.org().tx);
    if (!account) throw new ApiError(404, 'payment.no_account', 'No payment account connected yet');
    return account;
  });

  route(endpoints.setPaymentAccount, async ({ body }, ctx) => {
    const r = await viaProvider(() => setProviderAccount(ctx.org().tx, deps.payments, body.accountRef));
    if (r.ok) return r.account;
    throw new ApiError(422, 'payment.account_not_found', 'The payment provider does not know that account');
  });

  route(endpoints.createJobPayment, async ({ params }, ctx) => {
    const r = await viaProvider(() => createPayment(ctx.org().tx, deps.payments, params.jobId));
    if (r.ok) {
      // The provider's own card form takes the payment into the organization's account. The test
      // provider has no form: staging apps show a pretend-card button instead (completeTestPayment).
      const hasForm = deps.payments.key !== 'test';
      return { payment: r.payment, clientSecret: r.clientSecret, publicKey: hasForm ? (deps.paymentsPublicKey ?? null) : null, account: hasForm ? r.accountRef : null };
    }
    switch (r.reason) {
      case 'no_saved_card': // only asked for by the workers' automatic charge
        throw new Error('unreachable: the API never limits a payment to a saved card');
      case 'job_not_found':
        throw new ApiError(404, 'job.not_found', 'Job not found');
      case 'job_not_payable':
        throw new ApiError(409, 'payment.job_not_payable', `A ${r.status} job cannot be paid yet`, 'Take payment once the job is installed.');
      case 'already_paid':
        throw new ApiError(409, 'payment.already_paid', 'This job is already paid, or a payment is being completed');
      case 'no_account':
        throw new ApiError(409, 'payment.no_account', 'Connect a payment account first');
      case 'account_not_enabled':
        throw new ApiError(409, 'payment.account_not_enabled', 'The payment account cannot take charges yet', 'Finish setup with the payment provider.');
    }
  });

  route(endpoints.listJobPayments, async ({ params }, ctx) => {
    const { tx } = ctx.org();
    await requireJob(tx, params.jobId);
    return { items: await listJobPayments(tx, params.jobId) };
  });

  route(endpoints.requestRefund, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await requestRefund(tx, principal, params.paymentId, body);
    if (r.ok) return r.payment;
    switch (r.reason) {
      case 'not_found':
        throw new ApiError(404, 'payment.not_found', 'Payment not found');
      case 'not_refundable':
        throw new ApiError(409, 'payment.not_refundable', `A ${r.status} payment cannot be refunded`);
      case 'exceeds_refundable':
        throw new ApiError(422, 'refund.exceeds_refundable', 'That is more than is left to refund', `At most ${r.availableCents} cents can be refunded now.`);
    }
  });

  /*
   * Staging only (ADR 0031): finishes the job's pending payment as the test provider's webhook would, so
   * a pilot can be walked end to end without a real card. Refused unless the test provider is running,
   * which itself is refused in production. The event goes through the same applyProviderEvent as the
   * webhook: the ledger, the job's paid status and the events are exactly what a real payment produces.
   */
  route(endpoints.completeTestPayment, async ({ params, body }, ctx) => {
    if (deps.payments.key !== 'test' || !deps.completeTestCard) throw new ApiError(404, 'payment.test_unavailable', 'Test payments work only with the test payment provider');
    const { tx } = ctx.org();
    await requireJob(tx, params.jobId);
    const p = await pendingPaymentForJob(tx, params.jobId);
    if (!p || p.provider !== 'test') throw new ApiError(409, 'payment.not_pending', 'This job has no payment waiting for a card', 'Start the payment first.');
    const eventId = `evt_test_${randomUUID().replace(/-/g, '')}`;
    const common = { eventId, orgId: ctx.org().principal.orgId, lugsyId: p.id, accountRef: p.accountRef, providerRef: p.providerRef };
    const result = await applyProviderEvent(tx, 'test', body.outcome === 'succeeded'
      ? { kind: 'payment_succeeded', ...common, amountCents: p.amountCents, currency: p.currency }
      : { kind: 'payment_failed', ...common, failureCode: 'card_declined' });
    if (result !== 'applied') throw new ApiError(409, 'payment.not_pending', `The payment could not be finished (${result})`);
    const payment = await getPayment(tx, p.id);
    if (!payment) throw new Error('payment vanished');
    return payment;
  });

  route(endpoints.getJobLedger, async ({ params }, ctx) => {
    const { tx } = ctx.org();
    await requireJob(tx, params.jobId);
    return ledgerForJob(tx, params.jobId);
  });
}

/**
 * The provider's webhook. Not part of the public API: the provider calls it. The signature (with a
 * five-minute replay window) proves the event came from the provider; the organization comes from the
 * metadata LUGSY attached when it created the payment, and row-level security still applies.
 * Answers 400 to a bad signature, 503 for an event it cannot place yet and 500 when processing fails
 * (the provider retries both), 200 otherwise.
 */
export function paymentWebhook(app: Hono, deps: ApiDeps): void {
  app.post('/webhooks/payments', (c) =>
    tracer.startActiveSpan('webhook payments', async (span) => {
      let kind = 'unverified';
      let outcome = 'invalid_signature';
      try {
        const res = await handle(c, (k, o) => {
          kind = k;
          outcome = o;
        });
        span.setAttribute('http.response.status_code', res.status);
        return res;
      } catch (e) {
        outcome = 'error';
        span.recordException(e instanceof Error ? e : new Error(String(e)));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw e;
      } finally {
        span.setAttributes({ 'lugsy.webhook.kind': kind, 'lugsy.webhook.result': outcome });
        webhookCount.add(1, { kind, result: outcome });
        span.end();
      }
    }),
  );

  async function handle(c: Context, note: (kind: string, result: string) => void): Promise<Response> {
    const raw = await c.req.text();
    const headers = Object.fromEntries([...c.req.raw.headers.entries()].map(([k, v]) => [k.toLowerCase(), v]));
    const event = deps.payments.verifyWebhook(raw, headers, deps.now());
    const json = (status: number, body: unknown, type = 'application/json') => new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
    if (!event) {
      return json(400, problem({ status: 400, code: 'webhook.invalid_signature', title: 'Signature missing, invalid or too old', instance: c.req.path }), 'application/problem+json');
    }
    if (event.kind === 'ignored') {
      note('ignored', 'ignored');
      return json(200, { received: true, result: 'ignored' });
    }
    if (!isUuid(event.orgId)) {
      note(event.kind, 'no_organization');
      console.warn(`[webhook] ${event.kind} ${event.eventId} carries no LUGSY organization; acknowledged and ignored`);
      return json(200, { received: true, result: 'no_organization' });
    }
    // An event for a payment or refund this database does not show yet is rolled back, event id and
    // all, and the provider is asked to deliver it again later rather than having it silently dropped.
    let result: ApplyResult;
    try {
      result = await deps.tenancy.forSystem({ orgId: event.orgId, correlationId: randomUUID() }, async (tx) => {
        if (event.kind === 'card_saved' || event.kind === 'card_setup_failed') await lockBookingOfCard(tx, deps.payments.key, event.providerRef);
        const r = await applyProviderEvent(tx, deps.payments.key, event);
        if (RETRY_LATER.includes(r)) throw new RetryLater(r);
        // A saved card finishes the online booking it was saved for, in the same transaction.
        if (event.kind === 'card_saved' && (r === 'applied' || r === 'already_applied')) {
          const setup = await cardSetupByRef(tx, deps.payments.key, event.providerRef);
          if (setup?.status === 'saved') await confirmFromWebhook(tx, setup.bookingId);
        }
        return r;
      });
    } catch (e) {
      if (!(e instanceof RetryLater)) throw e;
      note(event.kind, 'retry_later');
      console.warn(`[webhook] ${event.kind} ${event.eventId} for org ${event.orgId}: ${e.result}; asked the provider to retry`);
      return json(503, problem({ status: 503, code: 'webhook.retry_later', title: 'Not ready for this event yet', instance: c.req.path }), 'application/problem+json');
    }
    note(event.kind, result);
    if (NEEDS_ATTENTION.includes(result)) {
      console.error(`[webhook] ${event.kind} ${event.eventId} for org ${event.orgId}: ${result}; needs a person to look`);
    }
    return json(200, { received: true, result });
  }
}
