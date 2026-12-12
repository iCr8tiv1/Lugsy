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
  version: z.number().int().positive(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Customer = z.infer<typeof Customer>;

export const CreateCustomerRequest = z.object({
  name: text(120),
  email: Email.nullable().optional(),
  phone: Phone.nullable().optional(),
  marketingOk: z.boolean().default(false),
});

export const UpdateCustomerRequest = z
  .object({
    /** The version you last read. A stale version gets 409 instead of overwriting someone else's change. */
    version: z.number().int().positive(),
    name: text(120).optional(),
    email: Email.nullable().optional(),
    phone: Phone.nullable().optional(),
    marketingOk: z.boolean().optional(),
  })
  .refine((b) => ['name', 'email', 'phone', 'marketingOk'].some((k) => k in b), 'Change at least one field');

export const ListCustomersQuery = z.object({
  /** Matches name, email or phone. */
  search: text(100).optional(),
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

export const AddLocationRequest = z.object({
  label: text(40).optional(),
  address: Address,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  /** Gate codes, parking, where the car usually sits. */
  siteNotes: text(500).optional(),
});

export const CustomerDetail = Customer.extend({ vehicles: z.array(Vehicle), locations: z.array(Location) });

// Endpoints -----------------------------------------------------------

const CustomerParams = z.object({ customerId: id });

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
