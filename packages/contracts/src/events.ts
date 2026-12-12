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

/**
 * Event payloads carry ids, counts and coarse facts, never personal details. The event log is
 * append-only and cannot be edited, so a name, email, phone, VIN, plate or exact address written
 * there could never be erased on request. Consumers look those up through the owning module.
 */
const uuid = z.string().uuid();

/** customer.created, version 1 */
export const CustomerCreatedV1 = z.object({ customerId: uuid, hasEmail: z.boolean(), hasPhone: z.boolean(), marketingOk: z.boolean() });
/** customer.updated, version 1: which fields changed, not their values */
export const CustomerUpdatedV1 = z.object({
  customerId: uuid,
  version: z.number().int().positive(),
  changed: z.array(z.enum(['name', 'email', 'phone', 'marketingOk'])).min(1),
});
/** vehicle.added, version 1 */
export const VehicleAddedV1 = z.object({
  customerId: uuid,
  vehicleId: uuid,
  year: z.number().int().nullable(),
  make: z.string().nullable(),
  model: z.string().nullable(),
  hasTireSize: z.boolean(),
});
/** location.added, version 1: H3 resolution 7 (about 5 km²) for demand maps, not the exact spot */
export const LocationAddedV1 = z.object({ customerId: uuid.nullable(), locationId: uuid, h3r7: z.string() });

/** Every event type, its current version and payload schema. core.emit validates against this. */
export const EVENTS = {
  'customer.created': { version: 1, payload: CustomerCreatedV1 },
  'customer.updated': { version: 1, payload: CustomerUpdatedV1 },
  'vehicle.added': { version: 1, payload: VehicleAddedV1 },
  'location.added': { version: 1, payload: LocationAddedV1 },
  'job.status_changed': { version: 1, payload: JobStatusChangedV1 },
} as const;
export type EventType = keyof typeof EVENTS;
export type EventPayload<T extends EventType> = z.input<(typeof EVENTS)[T]['payload']>;
