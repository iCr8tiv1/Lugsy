import { z } from 'zod';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const version = z.number().int().positive();
const timestamp = z.iso.datetime();

// Vans ----------------------------------------------------------------

export const VanCapabilities = z.object({
  /** Largest wheel the van's equipment handles, in inches. */
  maxRimIn: z.number().min(13).max(30).optional(),
  runFlat: z.boolean().optional(),
  tpmsTool: z.boolean().optional(),
});

const Point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

export const Van = z.object({
  id,
  name: z.string(),
  capabilities: VanCapabilities,
  /** Where the van starts and ends its day. */
  home: Point.nullable(),
  status: z.enum(['active', 'maintenance', 'retired']),
  version,
  createdAt: timestamp,
});
export type Van = z.infer<typeof Van>;

export const CreateVanRequest = z.object({
  name: z.string().trim().min(1).max(60),
  capabilities: VanCapabilities.default({}),
  home: Point.optional(),
});
export const UpdateVanRequest = z
  .object({
    version,
    name: z.string().trim().min(1).max(60).optional(),
    capabilities: VanCapabilities.optional(),
    home: Point.nullable().optional(),
    status: z.enum(['active', 'maintenance', 'retired']).optional(),
  })
  .refine((b) => Object.keys(b).some((k) => k !== 'version'), 'Change at least one field');

// Shifts --------------------------------------------------------------

export const Shift = z.object({
  id,
  userId: id,
  vanId: id.nullable(),
  start: timestamp,
  end: timestamp,
  clockInAt: timestamp.nullable(),
  clockOutAt: timestamp.nullable(),
  cancelledAt: timestamp.nullable(),
  version,
  createdAt: timestamp,
});
export type Shift = z.infer<typeof Shift>;

export const CreateShiftRequest = z
  .object({ userId: id, vanId: id.optional(), start: timestamp, end: timestamp })
  .refine((s) => Date.parse(s.end) > Date.parse(s.start), 'A shift must end after it starts')
  .refine((s) => Date.parse(s.end) - Date.parse(s.start) <= 16 * 3_600_000, 'A shift can be at most 16 hours');

export const ListShiftsQuery = z
  .object({
    from: timestamp,
    to: timestamp,
    /** A user id, or "me". People without dispatch.view always see only their own shifts. */
    userId: z.union([id, z.literal('me')]).optional(),
  })
  .refine((q) => Date.parse(q.to) > Date.parse(q.from), { message: '"to" must be after "from"', path: ['to'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 31 * 86_400_000, { message: 'A range can be at most 31 days', path: ['to'] });

export const UpdateShiftRequest = z
  .object({
    version,
    start: timestamp.optional(),
    end: timestamp.optional(),
    /** Change the van, or null for none. Jobs in the shift move to the new van. */
    vanId: id.nullable().optional(),
  })
  .refine((b) => b.start !== undefined || b.end !== undefined || 'vanId' in b, 'Change at least one field');

/** Who could take a job, and why each other person cannot. */
export const Candidate = z.object({
  userId: id,
  name: z.string(),
  available: z.boolean(),
  reason: z.enum(['no_shift', 'busy', 'van_cannot_handle']).nullable(),
  shiftId: id.nullable(),
  vanId: id.nullable(),
  /** Jobs that overlap this one, when the reason is busy. */
  busyWith: z.array(id),
  /** Already assigned to this job. */
  current: z.boolean(),
});
export type Candidate = z.infer<typeof Candidate>;
export const ShiftList = z.object({ items: z.array(Shift) });
export const VersionRequest = z.object({ version });

const VanParams = z.object({ vanId: id });
const ShiftParams = z.object({ shiftId: id });

export const listVans = defineEndpoint({
  operationId: 'listVans',
  method: 'GET',
  path: '/v1/vans',
  summary: 'The organization’s vans',
  tags: ['dispatch'],
  permission: 'dispatch.view',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(Van) }) },
});

export const createVan = defineEndpoint({
  operationId: 'createVan',
  method: 'POST',
  path: '/v1/vans',
  summary: 'Add a van',
  tags: ['dispatch'],
  permission: 'vans.manage',
  feature: null,
  sideEffects: true,
  request: { body: CreateVanRequest },
  response: { status: 201, body: Van },
});

export const updateVan = defineEndpoint({
  operationId: 'updateVan',
  method: 'PATCH',
  path: '/v1/vans/{vanId}',
  summary: 'Rename a van, change its equipment or home, or take it out of service',
  tags: ['dispatch'],
  permission: 'vans.manage',
  feature: null,
  sideEffects: true,
  request: { params: VanParams, body: UpdateVanRequest },
  response: { status: 200, body: Van },
});

export const listShifts = defineEndpoint({
  operationId: 'listShifts',
  method: 'GET',
  path: '/v1/shifts',
  summary: 'Shifts that overlap a time range',
  tags: ['dispatch'],
  // Technicians read their own shifts; seeing everyone's needs dispatch.view (checked in the handler).
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { query: ListShiftsQuery },
  response: { status: 200, body: ShiftList },
});

export const createShift = defineEndpoint({
  operationId: 'createShift',
  method: 'POST',
  path: '/v1/shifts',
  summary: 'Schedule a technician, optionally in a van. Overlapping shifts and double-booked vans are refused.',
  tags: ['dispatch'],
  permission: 'dispatch.manage',
  feature: null,
  sideEffects: true,
  request: { body: CreateShiftRequest },
  response: { status: 201, body: Shift },
});

export const updateShift = defineEndpoint({
  operationId: 'updateShift',
  method: 'PATCH',
  path: '/v1/shifts/{shiftId}',
  summary: 'Move, extend, shorten or change the van of a shift. Its jobs must still fit; they move to the new van.',
  tags: ['dispatch'],
  permission: 'dispatch.manage',
  feature: null,
  sideEffects: true,
  request: { params: ShiftParams, body: UpdateShiftRequest },
  response: { status: 200, body: Shift },
});

export const cancelShift = defineEndpoint({
  operationId: 'cancelShift',
  method: 'POST',
  path: '/v1/shifts/{shiftId}/cancel',
  summary: 'Cancel a shift. Refused while jobs are assigned inside it.',
  tags: ['dispatch'],
  permission: 'dispatch.manage',
  feature: null,
  sideEffects: true,
  request: { params: ShiftParams, body: VersionRequest },
  response: { status: 200, body: Shift },
});

export const clockIn = defineEndpoint({
  operationId: 'clockIn',
  method: 'POST',
  path: '/v1/shifts/{shiftId}/clock-in',
  summary: 'Start your shift: from 2 hours before it begins until it ends',
  tags: ['dispatch'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { params: ShiftParams, body: VersionRequest },
  response: { status: 200, body: Shift },
});

export const clockOut = defineEndpoint({
  operationId: 'clockOut',
  method: 'POST',
  path: '/v1/shifts/{shiftId}/clock-out',
  summary: 'End your shift',
  tags: ['dispatch'],
  permission: 'jobs.work',
  feature: null,
  sideEffects: true,
  request: { params: ShiftParams, body: VersionRequest },
  response: { status: 200, body: Shift },
});

export const listTechnicians = defineEndpoint({
  operationId: 'listTechnicians',
  method: 'GET',
  path: '/v1/technicians',
  summary: 'Everyone who does field work, by name: for shifts and assignment',
  tags: ['dispatch'],
  permission: 'dispatch.view',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(z.object({ userId: id, name: z.string() })) }) },
});
