import { assignPlannedJob } from '@lugsy/dispatch';
import { eraseMediaForCustomer, jobIdsForCustomer, type MediaStore } from '@lugsy/jobs';
import { createPayment, getPayment, isPermanentProviderError, processRefund, removeCardsForJobs, type PaymentGateway } from '@lugsy/money';
import { sendInvitationEmail, sendJobMessage, type MessageChannels, type MessageLinks } from '@lugsy/messages';
import { autoOrderTiresForJob, cancelOrderForCancelledJob, recordInstall, type Distributors } from '@lugsy/supply';
import { defineConsumer, type Consumer } from './consumer';
import { messagesCount } from './telemetry';

export interface ConsumerDeps {
  /** The payment processor, the same one the API uses. */
  payments: PaymentGateway;
  /** Tire distributor connections, the same ones the API uses. */
  distributors: Distributors;
  /** Private storage for job photos and signatures, the same one the API uses. */
  storage: MediaStore;
  /** Customer and invitation messages. Without it the message consumers are not run (tests of other work). */
  messages?: {
    /** Email and SMS senders; a channel that is off is null. */
    channels: MessageChannels;
    /** Where links in messages point. */
    links: MessageLinks;
    now: () => Date;
  };
}

/**
 * Every consumer the workers run. Modules export the work from src/public.ts; consumers here only
 * route events to it.
 */
export function buildConsumers(deps: ConsumerDeps): readonly Consumer[] {
  return [
    ...(deps.messages ? messageConsumers(deps.messages) : []),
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
     * Charges the card a customer saved when booking online, as soon as the technician marks the job
     * installed: the customer is not asked again. The new payment's id is this event's id, so a retry
     * after a crash reuses the provider's idempotency key and never charges twice (ADR 0016, 0031). No
     * saved card, no payment account, or a job paid another way: nothing to do, the technician collects
     * on site. A decline leaves the payment open for the technician to take another card on it.
     */
    defineConsumer({
      name: 'money.charge_saved_card',
      topics: ['job.status_changed'],
      handle: async (event, ctx) => {
        if (event.payload.to !== 'installed') return;
        if (await getPayment(ctx.tx, event.id)) return; // this event already started its payment
        try {
          const r = await createPayment(ctx.tx, deps.payments, event.aggregate.id, { paymentId: event.id, savedCardOnly: true });
          if (r.ok && r.payment.failureCode) console.warn(`[money] saved card for job ${event.aggregate.id} was declined (${r.payment.failureCode}); the technician collects on site`);
        } catch (e) {
          // The provider refused for good (a 4xx): no charge happened. Retrying cannot help; on-site
          // collection still can. A temporary failure is thrown again and retried with backoff.
          if (!isPermanentProviderError(e)) throw e;
          console.warn(`[money] could not charge the saved card for job ${event.aggregate.id}: ${e.code}; the technician collects on site`);
        }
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
    /**
     * An installed job's tires leave stock: from its van to the installed location. Recorded once per
     * job however often the event arrives; a job with no catalog tires or no stock location is skipped.
     */
    defineConsumer({
      name: 'supply.install_from_van',
      topics: ['job.status_changed'],
      handle: async (event, ctx) => {
        if (event.payload.to === 'installed') await recordInstall(ctx.tx, event.aggregate.id);
      },
    }),
    /**
     * A customer's erasure also deletes the photos and signatures on their jobs. Files are deleted before
     * the rows are marked, so a retry after a failure deletes what is left; deleting a missing file is fine.
     */
    defineConsumer({
      name: 'jobs.forget_media',
      topics: ['customer.erased'],
      handle: async (event, ctx) => {
        await eraseMediaForCustomer(ctx.tx, deps.storage, event.payload.customerId);
      },
    }),
  ];
}

/** Counts what a job message did on each channel (a redelivery counts as "already"). */
function count(kind: string, report: { email: string; sms: string } | null) {
  if (!report) return;
  messagesCount.add(1, { kind, channel: 'email', status: report.email });
  messagesCount.add(1, { kind, channel: 'sms', status: report.sms });
}

/** The message consumers (ADR 0028). */
function messageConsumers(m: NonNullable<ConsumerDeps['messages']>): Consumer[] {
  return [
    /**
     * Tells the customer about their job: booked, on the way (with the tracking link), done, cancelled.
     * Recorded per event, kind and channel, so a redelivery sends nothing twice; a message that is no
     * longer true when handled is recorded as outdated instead (ADR 0028).
     */
    defineConsumer({
      name: 'messages.job_status',
      topics: ['job.status_changed'],
      handle: async (event, ctx) => {
        const { from, to } = event.payload;
        const kind =
          to === 'booked' && from !== 'rescheduled' ? 'booking_confirmed'
            : to === 'en_route' ? 'on_the_way'
              : to === 'installed' ? 'job_done'
                : to === 'cancelled' ? 'booking_cancelled'
                  : null;
        if (!kind) return;
        const report = await sendJobMessage(ctx.tx, m.channels, m.links, { eventId: event.id, kind, jobId: event.aggregate.id, now: m.now() });
        count(kind, report);
      },
    }),
    /** A new time for the customer's appointment. */
    defineConsumer({
      name: 'messages.job_rescheduled',
      topics: ['job.rescheduled'],
      handle: async (event, ctx) => {
        const report = await sendJobMessage(ctx.tx, m.channels, m.links, { eventId: event.id, kind: 'booking_moved', jobId: event.payload.jobId, now: m.now(), windowStart: event.payload.windowStart });
        count('booking_moved', report);
      },
    }),
    /** Emails the person invited to join; nothing for an invitation already revoked or expired. */
    defineConsumer({
      name: 'messages.invitation',
      topics: ['member.invited'],
      handle: async (event, ctx) => {
        const status = await sendInvitationEmail(ctx.tx, m.channels, m.links, { eventId: event.id, invitationId: event.payload.invitationId });
        if (status) messagesCount.add(1, { kind: 'staff_invitation', channel: 'email', status });
      },
    }),
  ];
}
