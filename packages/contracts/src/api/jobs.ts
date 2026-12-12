import { z } from 'zod';
import { CurrencyCode } from '../money';
import { JobStatus } from '../events';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const MAX_WINDOW_HOURS = 12;

export const TimeWindow = z
  .object({ start: z.iso.datetime(), end: z.iso.datetime() })
  .refine((w) => Date.parse(w.end) > Date.parse(w.start), 'The window must end after it starts')
  .refine((w) => Date.parse(w.end) - Date.parse(w.start) <= MAX_WINDOW_HOURS * 3_600_000, `A window can be at most ${MAX_WINDOW_HOURS} hours`);

/** Why a job was held, cancelled or failed. Codes, not free text: they go into the event log. */
export const JobReasonCode = z.enum([
  'customer_request', 'customer_absent', 'wrong_tire', 'no_fit', 'lock_key_missing', 'wheel_damage',
  'weather', 'unsafe_site', 'van_breakdown', 'scheduling', 'other',
]);

export const JobLine = z.object({
  kind: z.enum(['tire', 'service', 'fee', 'discount', 'tax']),
  code: z.string(),
  description: z.string(),
  quantity: z.number(),
  unitCents: z.number().int(),
  totalCents: z.number().int(),
  tireProductId: id.nullable(),
});

export const Job = z.object({
  id,
  status: JobStatus,
  customerId: id,
  vehicleId: id,
  locationId: id,
  quoteId: id.nullable(),
  window: z.object({ start: z.iso.datetime(), end: z.iso.datetime() }),
  assignedUserId: id.nullable(),
  currency: CurrencyCode,
  totalCents: z.number().int(),
  lines: z.array(JobLine),
  /** Statuses the caller may move this job to right now, given their role. */
  nextStatuses: z.array(JobStatus),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Job = z.infer<typeof Job>;

export const CreateJobRequest = z.object({
  /** An accepted quote. Each quote books at most one job. */
  quoteId: id,
  /** One of the customer's current service locations. */
  locationId: id,
  /** Required when the quote has no vehicle; must be one of the customer's current vehicles. */
  vehicleId: id.optional(),
  window: TimeWindow,
});

const NEEDS_REASON = ['on_hold', 'cancelled', 'failed'] as const;
export const TransitionJobRequest = z
  .object({
    to: JobStatus,
    version: z.number().int().positive(),
    reason: JobReasonCode.optional(),
  })
  .refine((b) => !(NEEDS_REASON as readonly string[]).includes(b.to) || b.reason !== undefined, {
    message: 'Holding, cancelling or failing a job needs a reason',
    path: ['reason'],
  });

export const AssignJobRequest = z.object({ version: z.number().int().positive(), userId: id });
export const RescheduleJobRequest = z.object({ version: z.number().int().positive(), window: TimeWindow });

export const ListJobsQuery = z.object({
  status: JobStatus.optional(),
  /** Jobs whose window starts at or after this time. */
  from: z.iso.datetime().optional(),
  /** Jobs whose window starts before this time. */
  to: z.iso.datetime().optional(),
  /** A user id, or "me" for the caller's own jobs. */
  assignedTo: z.union([id, z.literal('me')]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});
export const JobPage = z.object({ items: z.array(Job), nextCursor: z.string().nullable() });

const JobParams = z.object({ jobId: id });

export const createJob = defineEndpoint({
  operationId: 'createJob',
  method: 'POST',
  path: '/v1/jobs',
  summary: 'Book a job from an accepted quote, at a service location, in a time window',
  tags: ['jobs'],
  permission: 'jobs.book',
  feature: null,
  sideEffects: true,
  request: { body: CreateJobRequest },
  response: { status: 201, body: Job },
});

export const getJob = defineEndpoint({
  operationId: 'getJob',
  method: 'GET',
  path: '/v1/jobs/{jobId}',
  summary: 'A job, its lines, and the statuses the caller may move it to',
  tags: ['jobs'],
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { params: JobParams },
  response: { status: 200, body: Job },
});

export const listJobs = defineEndpoint({
  operationId: 'listJobs',
  method: 'GET',
  path: '/v1/jobs',
  summary: 'Jobs by time window, earliest first; filter by status, dates, or who is assigned',
  tags: ['jobs'],
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { query: ListJobsQuery },
  response: { status: 200, body: JobPage },
});

export const transitionJob = defineEndpoint({
  operationId: 'transitionJob',
  method: 'POST',
  path: '/v1/jobs/{jobId}/transitions',
  summary: 'Move a job to its next status. Each move needs its own permission (see nextStatuses).',
  tags: ['jobs'],
  // Each move checks its own permission from the job lifecycle table; reading the job is the floor.
  permission: 'jobs.read',
  feature: null,
  sideEffects: true,
  request: { params: JobParams, body: TransitionJobRequest },
  response: { status: 200, body: Job },
});

export const assignJob = defineEndpoint({
  operationId: 'assignJob',
  method: 'POST',
  path: '/v1/jobs/{jobId}/assign',
  summary: 'Assign or reassign a technician. A booked job becomes assigned.',
  tags: ['jobs'],
  permission: 'jobs.assign',
  feature: null,
  sideEffects: true,
  request: { params: JobParams, body: AssignJobRequest },
  response: { status: 200, body: Job },
});

export const rescheduleJob = defineEndpoint({
  operationId: 'rescheduleJob',
  method: 'POST',
  path: '/v1/jobs/{jobId}/reschedule',
  summary: 'Move a job to a new time window. A job on hold goes back to booked.',
  tags: ['jobs'],
  permission: 'jobs.manage',
  feature: null,
  sideEffects: true,
  request: { params: JobParams, body: RescheduleJobRequest },
  response: { status: 200, body: Job },
});
