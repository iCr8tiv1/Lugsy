import { z } from 'zod';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const timestamp = z.iso.datetime();
const version = z.number().int().positive();

export const DispatchSettingsValues = z.object({
  /** Average driving speed for travel estimates, km/h. */
  averageSpeedKmh: z.number().min(10).max(120).default(40),
  /** Roads are longer than a straight line: distance × this. */
  roadFactor: z.number().min(1).max(2.5).default(1.35),
  /** Minutes on site for any job, plus this many per tire. */
  serviceMinutesBase: z.number().int().min(5).max(180).default(25),
  serviceMinutesPerTire: z.number().int().min(0).max(60).default(10),
  /** Slack added to every drive, minutes. */
  bufferMinutes: z.number().int().min(0).max(60).default(5),
  /** Build tomorrow's routes automatically each day. */
  autoPlan: z.boolean().default(true),
  /** When to build them, local time (24-hour HH:MM). */
  planAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, e.g. 18:00').default('18:00'),
  /** Give each planned job to its route's technician (jobs still waiting for tires get theirs when the tires arrive). */
  autoAssign: z.boolean().default(true),
});
export type DispatchSettingsValues = z.infer<typeof DispatchSettingsValues>;

export const DispatchSettings = DispatchSettingsValues.extend({ version: z.number().int().min(0) });
export const SetDispatchSettingsRequest = DispatchSettingsValues.extend({ version: version.optional() });

export const BoardStop = z.object({
  jobId: id,
  sequence: z.number().int(),
  /** Planned arrival and departure. */
  eta: timestamp,
  departAt: timestamp,
  /** The planned arrival is after the window closes (only for jobs a dispatcher assigned). */
  late: z.boolean(),
  window: z.object({ start: timestamp, end: timestamp }),
  /** The job's status now, not when it was planned. */
  status: z.string(),
  assignedUserId: id.nullable(),
  city: z.string(),
  point: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  /** Tires ordered but not in yet: the job is assigned when they arrive. */
  waitingForTires: z.boolean(),
  /** Codes of open exceptions on the job, e.g. tires_late. */
  exceptions: z.array(z.string()),
});

export const BoardRoute = z.object({
  routeId: id,
  shiftId: id,
  technician: z.object({ userId: id, name: z.string() }),
  van: z.object({ id, name: z.string() }).nullable(),
  shift: z.object({ start: timestamp, end: timestamp }),
  driveMinutes: z.number().int(),
  stops: z.array(BoardStop),
});

export const Board = z.object({
  date: z.iso.date(),
  timeZone: z.string(),
  plan: z
    .object({ id, number: z.number().int(), builtAt: timestamp, engineVersion: z.string(), trigger: z.enum(['manual', 'scheduled']), assignedCount: z.number().int() })
    .nullable(),
  routes: z.array(BoardRoute),
  /** Jobs the plan could not place, and why. */
  unplaced: z.array(z.object({ jobId: id, reason: z.enum(['no_shift', 'van_cannot_handle', 'no_room', 'no_location']), window: z.object({ start: timestamp, end: timestamp }), status: z.string() })),
  /** Jobs for the day that are not in the plan (booked after it was built): build again to route them. */
  notPlanned: z.array(z.object({ jobId: id, window: z.object({ start: timestamp, end: timestamp }), status: z.string() })),
});
export type Board = z.infer<typeof Board>;

export const BoardQuery = z.object({ date: z.iso.date() });
export const BuildPlanRequest = z.object({
  date: z.iso.date(),
  /** Give planned jobs to their technicians now. Defaults to the organization's autoAssign setting. */
  assign: z.boolean().optional(),
});

export const getDispatchSettings = defineEndpoint({
  operationId: 'getDispatchSettings',
  method: 'GET',
  path: '/v1/dispatch/settings',
  summary: 'Route planning settings: travel speeds, time on site, when to plan',
  tags: ['dispatch'],
  permission: 'dispatch.view',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: DispatchSettings },
});

export const setDispatchSettings = defineEndpoint({
  operationId: 'setDispatchSettings',
  method: 'PUT',
  path: '/v1/dispatch/settings',
  summary: 'Change route planning settings',
  tags: ['dispatch'],
  permission: 'dispatch.manage',
  feature: null,
  sideEffects: true,
  request: { body: SetDispatchSettingsRequest },
  response: { status: 200, body: DispatchSettings },
});

export const buildPlan = defineEndpoint({
  operationId: 'buildPlan',
  method: 'POST',
  path: '/v1/dispatch/plans',
  summary: 'Build (or rebuild) a day’s routes; the new plan replaces the current one',
  tags: ['dispatch'],
  permission: 'dispatch.manage',
  feature: null,
  sideEffects: true,
  request: { body: BuildPlanRequest },
  response: { status: 201, body: Board },
});

export const getBoard = defineEndpoint({
  operationId: 'getBoard',
  method: 'GET',
  path: '/v1/dispatch/board',
  summary: 'The day on one screen: each technician’s route with live job status, and what is not placed',
  tags: ['dispatch'],
  permission: 'dispatch.view',
  feature: null,
  sideEffects: false,
  request: { query: BoardQuery },
  response: { status: 200, body: Board },
});
