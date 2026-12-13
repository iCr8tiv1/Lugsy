import { z } from 'zod';
import { defineEndpoint } from './endpoint';
import { Job } from './jobs';
import { CHECKLIST_PHOTO_KINDS, MEASURE_UNITS } from './service-studio';

/**
 * The technician's side of a job: the day's route, progress through the field statuses, the
 * checklist, photos and signatures, and GPS points. Built for a phone that loses signal: every write
 * carries its own Idempotency-Key, says when it happened on the phone (`at`), and is safe to send
 * again after the outcome was lost. A step that already took effect answers with the current state
 * and `applied: false` instead of an error.
 */

const id = z.uuid();
const timestamp = z.iso.datetime();
/** When it happened, by the phone's clock. Offsets are accepted (e.g. 2026-12-14T09:05:00-05:00). */
const fieldAt = z.iso.datetime({ offset: true });
const JobParams = z.object({ jobId: id });

/** The statuses a technician moves a job through in the field, in order. */
export const FieldStatus = z.enum(['en_route', 'on_site', 'installed']);
export type FieldStatus = z.infer<typeof FieldStatus>;

// The day ------------------------------------------------------------------

export const TechStop = z.object({
  jobId: id,
  sequence: z.number().int(),
  status: z.string(),
  window: z.object({ start: timestamp, end: timestamp }),
  /** Planned arrival and departure from the route plan. */
  eta: timestamp,
  departAt: timestamp,
  late: z.boolean(),
  /** Town and map point only; the street address comes from GET /v1/jobs/{jobId}/site once the job is the caller's. */
  city: z.string(),
  point: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  tires: z.array(z.object({ description: z.string(), quantity: z.number() })),
  checklist: z.object({ required: z.number().int(), done: z.number().int() }),
});

export const TechDay = z.object({
  date: z.iso.date(),
  timeZone: z.string(),
  /** The caller's shift that day, if any. Pings are accepted only while it is clocked in and has a van. */
  shift: z
    .object({ id, start: timestamp, end: timestamp, clockInAt: timestamp.nullable(), clockOutAt: timestamp.nullable(), version: z.number().int().positive() })
    .nullable(),
  van: z.object({ id, name: z.string() }).nullable(),
  /** The current route plan's stops for the caller, in order. */
  stops: z.array(TechStop),
  /** Jobs assigned to the caller that day that the route does not include (assigned after it was built). */
  otherJobs: z.array(z.object({ jobId: id, status: z.string(), window: z.object({ start: timestamp, end: timestamp }) })),
});
export type TechDay = z.infer<typeof TechDay>;

export const TechDayQuery = z.object({ date: z.iso.date() });

// Progress ---------------------------------------------------------------

export const RecordProgressRequest = z.object({ to: FieldStatus, at: fieldAt });

export const ProgressResult = z.object({
  job: Job,
  /** false when the job had already reached this point: a repeat of an earlier send, or the office moved it. */
  applied: z.boolean(),
});

// Checklist --------------------------------------------------------------

export const ChecklistItem = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['confirm', 'measure', 'photo', 'signature']),
  required: z.boolean(),
  unit: z.enum(MEASURE_UNITS).nullable(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  photoKind: z.enum(CHECKLIST_PHOTO_KINDS).nullable(),
  done: z.boolean(),
  value: z.number().nullable(),
  mediaId: id.nullable(),
  /** When the technician recorded it, by the phone's clock. */
  at: timestamp.nullable(),
  version: z.number().int().min(0),
});
export type ChecklistItem = z.infer<typeof ChecklistItem>;

export const JobChecklist = z.object({
  jobId: id,
  items: z.array(ChecklistItem),
  /** Every required step is recorded: the job can be marked installed. */
  complete: z.boolean(),
  /** Keys of the required steps still to record. */
  missing: z.array(z.string()),
});
export type JobChecklist = z.infer<typeof JobChecklist>;

export const StepParams = z.object({ jobId: id, stepKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/) });

/** Confirm steps send done: true; measure steps a value; photo and signature steps a stored media id. */
export const RecordStepRequest = z
  .object({ at: fieldAt, done: z.literal(true).optional(), value: z.number().finite().optional(), mediaId: id.optional() })
  .refine((b) => [b.done, b.value, b.mediaId].filter((v) => v !== undefined).length === 1, 'Send exactly one of done, value or mediaId');

export const StepResult = z.object({
  step: ChecklistItem,
  /** false when a later recording of this step already exists (an older send arriving late) or this exact one was already applied. */
  applied: z.boolean(),
});

// Photos and signatures --------------------------------------------------

export const MediaKind = z.enum([...CHECKLIST_PHOTO_KINDS, 'signature']);
export const MEDIA_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] as const;
/** Largest single upload. Phones resize photos before sending. */
import { MAX_MEDIA_BYTES } from '../light';
export { MAX_MEDIA_BYTES };

export const CreateMediaRequest = z.object({
  kind: MediaKind,
  contentType: z.enum(MEDIA_CONTENT_TYPES),
  bytes: z.number().int().min(1).max(MAX_MEDIA_BYTES),
  takenAt: fieldAt,
});

export const Media = z.object({
  id,
  jobId: id,
  kind: MediaKind,
  status: z.enum(['pending', 'stored', 'erased']),
  contentType: z.string(),
  bytes: z.number().int(),
  takenAt: timestamp,
  /** A short-lived link to view a stored item; null otherwise. Never store it: ask again when it expires. */
  downloadUrl: z.string().nullable(),
  downloadExpiresAt: timestamp.nullable(),
});
export type Media = z.infer<typeof Media>;

export const MediaUpload = z.object({
  media: Media,
  /** Send the file with this method, URL and headers before it expires, then call complete. */
  upload: z.object({ method: z.literal('PUT'), url: z.string(), headers: z.record(z.string(), z.string()), expiresAt: timestamp }),
});

export const MediaList = z.object({ items: z.array(Media) });
export const MediaParams = z.object({ jobId: id, mediaId: id });

// GPS --------------------------------------------------------------------

export const PingPoint = z.object({
  at: fieldAt,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speedMps: z.number().min(0).max(100).optional(),
  headingDeg: z.number().min(0).max(360).optional(),
  accuracyM: z.number().min(0).max(10_000).optional(),
});

export const PingBatch = z.object({ points: z.array(PingPoint).min(1).max(500) });

export const PingResult = z.object({
  /** Points stored now. */
  accepted: z.number().int(),
  /** Points already stored by an earlier send of the same batch. */
  duplicates: z.number().int(),
  /** Points outside the clocked-in time, or too inaccurate, too old or in the future: dropped. */
  ignored: z.number().int(),
});

// Endpoints --------------------------------------------------------------

export const getTechDay = defineEndpoint({
  operationId: 'getTechDay',
  method: 'GET',
  path: '/v1/tech/day',
  summary: "The caller's shift, van and route for a day, with each stop's checklist progress",
  tags: ['field'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: false,
  request: { query: TechDayQuery },
  response: { status: 200, body: TechDay },
});

export const recordProgress = defineEndpoint({
  operationId: 'recordProgress',
  method: 'POST',
  path: '/v1/jobs/{jobId}/progress',
  summary: 'Move your job on: on the way, on site, installed (needs the checklist done). Safe to resend.',
  tags: ['field'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { params: JobParams, body: RecordProgressRequest },
  response: { status: 200, body: ProgressResult },
});

export const getChecklist = defineEndpoint({
  operationId: 'getChecklist',
  method: 'GET',
  path: '/v1/jobs/{jobId}/checklist',
  summary: "The job's checklist and what has been recorded",
  tags: ['field'],
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { params: JobParams },
  response: { status: 200, body: JobChecklist },
});

export const recordStep = defineEndpoint({
  operationId: 'recordStep',
  method: 'PUT',
  path: '/v1/jobs/{jobId}/checklist/{stepKey}',
  summary: 'Record a checklist step while on site. The latest recording by the phone clock wins.',
  tags: ['field'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { params: StepParams, body: RecordStepRequest },
  response: { status: 200, body: StepResult },
});

export const createMedia = defineEndpoint({
  operationId: 'createMedia',
  method: 'POST',
  path: '/v1/jobs/{jobId}/media',
  summary: 'Start a photo or signature upload: returns a short-lived private upload link',
  tags: ['field'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { params: JobParams, body: CreateMediaRequest },
  response: { status: 201, body: MediaUpload },
});

export const completeMedia = defineEndpoint({
  operationId: 'completeMedia',
  method: 'POST',
  path: '/v1/jobs/{jobId}/media/{mediaId}/complete',
  summary: 'Confirm an upload finished; the item can then be used for a checklist step',
  tags: ['field'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { params: MediaParams },
  response: { status: 200, body: Media },
});

export const listMedia = defineEndpoint({
  operationId: 'listMedia',
  method: 'GET',
  path: '/v1/jobs/{jobId}/media',
  summary: "A job's photos and signature, with short-lived view links",
  tags: ['field'],
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { params: JobParams },
  response: { status: 200, body: MediaList },
});

export const sendPings = defineEndpoint({
  operationId: 'sendPings',
  method: 'POST',
  path: '/v1/tech/pings',
  summary: 'Send GPS points in a batch while clocked in. Points already stored are skipped.',
  tags: ['field'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { body: PingBatch },
  response: { status: 200, body: PingResult },
});
