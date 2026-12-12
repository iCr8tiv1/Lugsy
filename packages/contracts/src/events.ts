import { z } from 'zod';

/** The envelope every LUGSY event travels in. Payload schemas are per event type and version. */
export const EventEnvelope = z.object({
  id: z.string().uuid(),
  type: z.string().regex(/^[a-z]+\.[a-z_]+$/), // module.thing_happened
  version: z.number().int().positive(),
  orgId: z.string().uuid(),
  aggregate: z.object({ type: z.string(), id: z.string().uuid() }),
  actor: z.object({ kind: z.enum(['user', 'system', 'ai', 'integration']), id: z.string().uuid().optional() }),
  correlationId: z.string().uuid().optional(),
  occurredAt: z.string().datetime(),
  payload: z.record(z.string(), z.unknown()),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const JobStatus = z.enum([
  'draft', 'booked', 'tires_ordered', 'tires_received', 'assigned', 'en_route', 'on_site',
  'installed', 'paid', 'closed', 'on_hold', 'rescheduled', 'cancelled', 'failed',
]);
export type JobStatus = z.infer<typeof JobStatus>;

/** job.status_changed, version 1 */
export const JobStatusChangedV1 = z.object({ to: JobStatus, version: z.number().int().positive(), reason: z.record(z.string(), z.unknown()).optional() });
export type JobStatusChangedV1 = z.infer<typeof JobStatusChangedV1>;
