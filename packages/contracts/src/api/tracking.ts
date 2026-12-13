import { z } from 'zod';
import { defineEndpoint } from './endpoint';

/**
 * What a customer sees when they open the link in their booking messages (ADR 0028). Anyone holding
 * the link can open it, and links get forwarded, so it shows no name, address, vehicle or price: only
 * how the job is going, the technician's first name and, while they are on the way, where the van is.
 */

export const TrackingToken = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
export const TrackingPhase = z.enum(['scheduled', 'on_the_way', 'arrived', 'done', 'on_hold', 'cancelled']);
export type TrackingPhase = z.infer<typeof TrackingPhase>;

export const Tracking = z.object({
  company: z.object({ name: z.string() }),
  phase: TrackingPhase,
  /** The booked window, and the time zone to show it in. */
  window: z.object({ start: z.iso.datetime(), end: z.iso.datetime() }),
  timeZone: z.string(),
  /** Once a technician is assigned. */
  technician: z.object({ firstName: z.string() }).nullable(),
  /** Only while the technician is on the way and the van reported in the last 10 minutes. */
  van: z.object({ lat: z.number(), lng: z.number(), headingDeg: z.number().nullable(), at: z.iso.datetime() }).nullable(),
  /** Minutes until arrival, estimated from the van's position and the company's travel speed. Only with `van`. */
  etaMinutes: z.number().int().min(0).nullable(),
  /** When this answer was made. Pages ask again every 15–30 seconds while on the way. */
  asOf: z.iso.datetime(),
});
export type Tracking = z.infer<typeof Tracking>;

export const getTracking = defineEndpoint({
  operationId: 'getTracking',
  method: 'GET',
  path: '/v1/public/track/{token}',
  summary: "Follow a job from the link in the customer's messages: progress, and the van while it is on the way",
  tags: ['public-tracking'],
  permission: 'public',
  feature: null,
  sideEffects: false,
  request: { params: z.object({ token: TrackingToken }) },
  response: { status: 200, body: Tracking },
});
