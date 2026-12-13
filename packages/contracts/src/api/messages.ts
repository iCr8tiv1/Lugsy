import { z } from 'zod';
import { defineEndpoint } from './endpoint';

/** Messages LUGSY sent to a customer or a person invited to join (ADR 0028). The words are not kept. */

export const MessageKind = z.enum(['booking_confirmed', 'booking_moved', 'on_the_way', 'job_done', 'booking_cancelled', 'staff_invitation']);
export type MessageKind = z.infer<typeof MessageKind>;
export const MessageChannel = z.enum(['email', 'sms']);
export type MessageChannel = z.infer<typeof MessageChannel>;

export const Message = z.object({
  id: z.uuid(),
  kind: MessageKind,
  channel: MessageChannel,
  status: z.enum(['sent', 'failed', 'skipped']),
  /** Why it was not sent: no_address, no_consent, customer_erased, not_configured, outdated (the event arrived after things changed). */
  skipReason: z.string().nullable(),
  /** The provider's error code when it refused. */
  errorCode: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type Message = z.infer<typeof Message>;

export const listJobMessages = defineEndpoint({
  operationId: 'listJobMessages',
  method: 'GET',
  path: '/v1/jobs/{jobId}/messages',
  summary: 'What the customer was sent about a job, and what was not sent and why',
  tags: ['messages'],
  permission: 'customers.read',
  feature: null,
  sideEffects: false,
  request: { params: z.object({ jobId: z.uuid() }) },
  response: { status: 200, body: z.object({ items: z.array(Message) }) },
});
