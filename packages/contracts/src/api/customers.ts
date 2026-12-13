import { z } from 'zod';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const timestamp = z.iso.datetime();
const text = (max: number) => z.string().trim().min(1).max(max);

/** Phone numbers are E.164 so they dial and match the same way everywhere: +16175550123. */
export const Phone = z.string().regex(/^\+[1-9]\d{6,14}$/, 'Use E.164 format, e.g. +16175550123');
export const Email = z.email().max(254);

/** P215/60R16, 225/65R17, LT265/70R17, 245/40ZR18, or flotation sizes like 33x12.50R15. */
export const TireSize = z
  .string()
  .regex(/^((P|LT)?\d{3}\/\d{2}Z?R\d{2}|\d{2}x\d{1,2}\.\d{2}R\d{2}(LT)?)$/, 'Use a tire size such as 225/65R17');

export const Vin = z
  .string()
  .regex(/^[A-HJ-NPR-Z0-9]{17}$/i, 'A VIN is 17 letters and digits, without I, O or Q');

// Customers -----------------------------------------------------------

export const Customer = z.object({
  id,
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  marketingOk: z.boolean(),
  /** Agreed to text messages about their bookings. Email needs no separate agreement. */
  textsOk: z.boolean(),
  version: z.number().int().positive(),
  createdAt: timestamp,
  updatedAt: timestamp,
  /** Set once the customer's personal details were erased on request. */
  erasedAt: timestamp.nullable(),
});
export type Customer = z.infer<typeof Customer>;

export const CreateCustomerRequest = z.object({
  name: text(120),
  email: Email.nullable().optional(),
  phone: Phone.nullable().optional(),
  marketingOk: z.boolean().default(false),
  /** Only when the customer said yes to texts about their bookings. */
  textsOk: z.boolean().default(false),
  /**
   * A customer with the same phone or email already on file gets 409 customer.possible_duplicate,
   * listing the existing record in `related`. Send true to create a separate customer anyway.
   */
  allowDuplicate: z.boolean().default(false),
});

export const UpdateCustomerRequest = z
  .object({
    /** The version you last read. A stale version gets 409 instead of overwriting someone else's change. */
    version: z.number().int().positive(),
    name: text(120).optional(),
    email: Email.nullable().optional(),
    phone: Phone.nullable().optional(),
    marketingOk: z.boolean().optional(),
    textsOk: z.boolean().optional(),
    /** As on create: a new phone or email already on another customer gets 409 unless this is true. */
    allowDuplicate: z.boolean().optional(),
  })
  .refine((b) => ['name', 'email', 'phone', 'marketingOk', 'textsOk'].some((k) => k in b), 'Change at least one field');

export const ListCustomersQuery = z.object({
  /**
   * Type-ahead search: every word must start a word of the name, the email, or the phone digits
   * (full number, last 10 or last 4). "mar lop", "maria@", "617555" and "0142" all work.
   */
  search: z.string().trim().min(3, 'Type at least 3 characters').max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** nextCursor from the previous page. */
  cursor: id.optional(),
});

export const CustomerPage = z.object({ items: z.array(Customer), nextCursor: id.nullable() });

// Vehicles ------------------------------------------------------------

export const Vehicle = z.object({
  id,
  customerId: id,
  year: z.number().int().nullable(),
  make: z.string().nullable(),
  model: z.string().nullable(),
  trim: z.string().nullable(),
  vin: z.string().nullable(),
  plate: z.string().nullable(),
  plateRegion: z.string().nullable(),
  frontTireSize: z.string().nullable(),
  /** Null when the rear matches the front. */
  rearTireSize: z.string().nullable(),
  version: z.number().int().positive(),
  createdAt: timestamp,
});
export type Vehicle = z.infer<typeof Vehicle>;

export const AddVehicleRequest = z.object({
  year: z.number().int().min(1950).max(2100).optional(),
  make: text(60).optional(),
  model: text(60).optional(),
  trim: text(60).optional(),
  vin: Vin.optional(),
  plate: text(12).optional(),
  plateRegion: text(10).optional(),
  frontTireSize: TireSize.optional(),
  rearTireSize: TireSize.optional(),
});

// Locations -----------------------------------------------------------

export const Address = z.object({
  line1: text(120),
  line2: text(120).optional(),
  city: text(80),
  region: text(40),
  postalCode: text(12),
  country: z.string().regex(/^[A-Z]{2}$/, 'Two-letter country code, e.g. US'),
});

export const Location = z.object({
  id,
  customerId: id.nullable(),
  label: z.string().nullable(),
  address: Address,
  lat: z.number(),
  lng: z.number(),
  /** H3 cell at resolution 9 (about 0.1 km²): the dispatch and demand grid. */
  h3r9: z.string(),
  siteNotes: z.string().nullable(),
  version: z.number().int().positive(),
  createdAt: timestamp,
});
export type Location = z.infer<typeof Location>;

export const AddLocationRequest = z
  .object({
    label: text(40).optional(),
    address: Address,
    /** The map point. Leave both out and the API looks the address up (422 address.not_found if it cannot). */
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    /** Gate codes, parking, where the car usually sits. */
    siteNotes: text(500).optional(),
  })
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), { message: 'Give both lat and lng, or neither', path: ['lng'] });

export const UpdateVehicleRequest = z
  .object({
    version: z.number().int().positive(),
    year: z.number().int().min(1950).max(2100).nullable().optional(),
    make: text(60).nullable().optional(),
    model: text(60).nullable().optional(),
    trim: text(60).nullable().optional(),
    vin: Vin.nullable().optional(),
    plate: text(12).nullable().optional(),
    plateRegion: text(10).nullable().optional(),
    frontTireSize: TireSize.nullable().optional(),
    rearTireSize: TireSize.nullable().optional(),
  })
  .refine((b) => Object.keys(b).some((k) => k !== 'version'), 'Change at least one field');

export const UpdateLocationRequest = z
  .object({
    version: z.number().int().positive(),
    label: text(40).nullable().optional(),
    siteNotes: text(500).nullable().optional(),
    /** Moving a location replaces the address and map point together. */
    place: z.object({ address: Address, lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
  })
  .refine((b) => Object.keys(b).some((k) => k !== 'version'), 'Change at least one field');

export const Removed = z.object({ id, removedAt: timestamp });

export const EraseCustomerRequest = z.object({
  /** Erasure cannot be undone. The caller must say so explicitly. */
  confirm: z.literal(true),
});

export const CustomerDetail = Customer.extend({ vehicles: z.array(Vehicle), locations: z.array(Location) });
export type CustomerDetail = z.infer<typeof CustomerDetail>;

// Endpoints -----------------------------------------------------------

const CustomerParams = z.object({ customerId: id });
const VehicleParams = z.object({ customerId: id, vehicleId: id });
const LocationParams = z.object({ customerId: id, locationId: id });

export const createCustomer = defineEndpoint({
  operationId: 'createCustomer',
  method: 'POST',
  path: '/v1/customers',
  summary: 'Create a customer',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { body: CreateCustomerRequest },
  response: { status: 201, body: Customer },
});

export const listCustomers = defineEndpoint({
  operationId: 'listCustomers',
  method: 'GET',
  path: '/v1/customers',
  summary: 'List or search customers, newest first',
  tags: ['customers'],
  permission: 'customers.read',
  feature: null,
  sideEffects: false,
  request: { query: ListCustomersQuery },
  response: { status: 200, body: CustomerPage },
});

export const getCustomer = defineEndpoint({
  operationId: 'getCustomer',
  method: 'GET',
  path: '/v1/customers/{customerId}',
  summary: 'A customer with their vehicles and service locations',
  tags: ['customers'],
  permission: 'customers.read',
  feature: null,
  sideEffects: false,
  request: { params: CustomerParams },
  response: { status: 200, body: CustomerDetail },
});

export const updateCustomer = defineEndpoint({
  operationId: 'updateCustomer',
  method: 'PATCH',
  path: '/v1/customers/{customerId}',
  summary: 'Change a customer’s details',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: CustomerParams, body: UpdateCustomerRequest },
  response: { status: 200, body: Customer },
});

export const addVehicle = defineEndpoint({
  operationId: 'addVehicle',
  method: 'POST',
  path: '/v1/customers/{customerId}/vehicles',
  summary: 'Add a vehicle to a customer',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: CustomerParams, body: AddVehicleRequest },
  response: { status: 201, body: Vehicle },
});

export const addLocation = defineEndpoint({
  operationId: 'addLocation',
  method: 'POST',
  path: '/v1/customers/{customerId}/locations',
  summary: 'Add a service location to a customer',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: CustomerParams, body: AddLocationRequest },
  response: { status: 201, body: Location },
});

export const updateVehicle = defineEndpoint({
  operationId: 'updateVehicle',
  method: 'PATCH',
  path: '/v1/customers/{customerId}/vehicles/{vehicleId}',
  summary: 'Correct a vehicle’s details',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: VehicleParams, body: UpdateVehicleRequest },
  response: { status: 200, body: Vehicle },
});

export const removeVehicle = defineEndpoint({
  operationId: 'removeVehicle',
  method: 'DELETE',
  path: '/v1/customers/{customerId}/vehicles/{vehicleId}',
  summary: 'Remove a vehicle the customer no longer has (past jobs keep their link)',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: VehicleParams },
  response: { status: 200, body: Removed },
});

export const updateLocation = defineEndpoint({
  operationId: 'updateLocation',
  method: 'PATCH',
  path: '/v1/customers/{customerId}/locations/{locationId}',
  summary: 'Change a service location’s label, notes, or address and map point',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: LocationParams, body: UpdateLocationRequest },
  response: { status: 200, body: Location },
});

export const removeLocation = defineEndpoint({
  operationId: 'removeLocation',
  method: 'DELETE',
  path: '/v1/customers/{customerId}/locations/{locationId}',
  summary: 'Remove a service location (past jobs keep their link)',
  tags: ['customers'],
  permission: 'customers.manage',
  feature: null,
  sideEffects: true,
  request: { params: LocationParams },
  response: { status: 200, body: Removed },
});

export const eraseCustomer = defineEndpoint({
  operationId: 'eraseCustomer',
  method: 'POST',
  path: '/v1/customers/{customerId}/erase',
  summary: 'Erase a customer’s personal details on request. Irreversible; job history keeps an anonymous record.',
  tags: ['customers'],
  permission: 'customers.erase',
  feature: null,
  sideEffects: true,
  request: { params: CustomerParams, body: EraseCustomerRequest },
  response: { status: 200, body: Customer },
});
