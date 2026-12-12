import { jobIdsForCustomer } from '@lugsy/jobs';
import { processRefund, removeCardsForJobs, type PaymentGateway } from '@lugsy/money';
import { defineConsumer, type Consumer } from './consumer';

export interface ConsumerDeps {
  /** The payment processor, the same one the API uses. */
  payments: PaymentGateway;
}

/**
 * Every consumer the workers run. Modules export the work from src/public.ts; consumers here only
 * route events to it.
 */
export function buildConsumers(deps: ConsumerDeps): readonly Consumer[] {
  return [
    /**
     * Sends a requested refund to the provider. The provider call is idempotent on the refund id, so a
     * redelivery or a retry after a crash never refunds twice. A temporary failure throws, and the relay
     * retries with backoff; a permanent refusal marks the refund failed and emits refund.failed.
     */
    defineConsumer({
      name: 'money.refunds',
      topics: ['refund.requested'],
      handle: async (event, ctx) => {
        await processRefund(ctx.tx, deps.payments, event.payload.refundId);
      },
    }),
    /**
     * A customer's erasure also forgets the cards they saved when booking online, so none can be
     * charged later. Safe to repeat: removed cards stay removed.
     */
    defineConsumer({
      name: 'money.forget_cards',
      topics: ['customer.erased'],
      handle: async (event, ctx) => {
        await removeCardsForJobs(ctx.tx, await jobIdsForCustomer(ctx.tx, event.payload.customerId));
      },
    }),
  ];
}
