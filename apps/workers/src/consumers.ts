import { assignPlannedJob } from '@lugsy/dispatch';
import { jobIdsForCustomer } from '@lugsy/jobs';
import { processRefund, removeCardsForJobs, type PaymentGateway } from '@lugsy/money';
import { autoOrderTiresForJob, cancelOrderForCancelledJob, type Distributors } from '@lugsy/supply';
import { defineConsumer, type Consumer } from './consumer';

export interface ConsumerDeps {
  /** The payment processor, the same one the API uses. */
  payments: PaymentGateway;
  /** Tire distributor connections, the same ones the API uses. */
  distributors: Distributors;
}

/**
 * Every consumer the workers run. Modules export the work from src/public.ts; consumers here only
 * route events to it.
 */
export function buildConsumers(deps: ConsumerDeps): readonly Consumer[] {
  return [
    /**
     * Orders a newly booked job's tires when the default distributor account auto-orders. Safe to
     * repeat: a job with a live order is left alone. Missing setup (no account, no hub) is not an error.
     */
    defineConsumer({
      name: 'supply.auto_order',
      topics: ['job.status_changed'],
      handle: async (event, ctx) => {
        if (event.payload.to !== 'booked' || event.payload.from === 'rescheduled') return;
        await autoOrderTiresForJob(ctx.tx, deps.distributors, event.aggregate.id);
      },
    }),
    /** Tires in for a job the current plan has routed: give it to that route's technician. */
    defineConsumer({
      name: 'dispatch.assign_planned',
      topics: ['job.status_changed'],
      handle: async (event, ctx) => {
        if (event.payload.to === 'tires_received') await assignPlannedJob(ctx.tx, event.aggregate.id);
      },
    }),
    /** A cancelled job's tire order is cancelled too, if the tires have not arrived. */
    defineConsumer({
      name: 'supply.cancel_with_job',
      topics: ['job.status_changed'],
      handle: async (event, ctx) => {
        if (event.payload.to === 'cancelled') await cancelOrderForCancelledJob(ctx.tx, deps.distributors, event.aggregate.id);
      },
    }),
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
