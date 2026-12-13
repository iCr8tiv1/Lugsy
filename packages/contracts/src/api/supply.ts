import { z } from 'zod';
import { CurrencyCode } from '../money';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const timestamp = z.iso.datetime();
const version = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);

// Distributor accounts and stock locations ------------------------------

export const DistributorSettings = z.object({
  /** Order a booked job's tires automatically, as soon as it is booked. */
  autoOrder: z.boolean().default(true),
  /** The distributor must confirm the order this many hours before the job's window starts. */
  confirmLeadHours: z.number().int().min(1).max(168).default(24),
  /** The tires must be in the hub this many hours before the window starts. */
  receiveLeadHours: z.number().int().min(0).max(72).default(3),
});

export const DistributorAccount = z.object({
  id,
  /** Which connection places the orders: 'manual' (staff order on the distributor's site and confirm here). */
  distributorKey: z.string(),
  name: z.string(),
  accountRef: z.string(),
  isDefault: z.boolean(),
  active: z.boolean(),
  settings: DistributorSettings,
  version,
});
export type DistributorAccount = z.infer<typeof DistributorAccount>;

export const CreateDistributorAccountRequest = z.object({
  distributorKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
  name: text(80),
  /** The dealer or account number at the distributor. */
  accountRef: text(60),
  isDefault: z.boolean().default(true),
  settings: DistributorSettings.default({ autoOrder: true, confirmLeadHours: 24, receiveLeadHours: 3 }),
});

export const StockLocationKind = z.enum(['hub', 'van']);

export const StockLocation = z.object({
  id,
  kind: z.enum(['hub', 'van', 'in_transit', 'supplier', 'disposal']),
  name: z.string(),
  vanId: id.nullable(),
  isDefaultHub: z.boolean(),
  version,
});
export type StockLocation = z.infer<typeof StockLocation>;

export const CreateStockLocationRequest = z.object({
  kind: StockLocationKind,
  name: text(80),
  /** For a van's own stock. */
  vanId: id.optional(),
  /** Where ordered tires are delivered. One per organization. */
  isDefaultHub: z.boolean().default(false),
});

// Supplier orders ---------------------------------------------------------

export const SupplierOrderStatus = z.enum(['draft', 'placed', 'confirmed', 'shipped', 'received', 'cancelled', 'returned']);

export const SupplierOrderLine = z.object({
  id,
  productId: id,
  description: z.string(),
  quantity: z.number().int(),
  receivedQuantity: z.number().int(),
  unitCostCents: z.number().int(),
});

export const SupplierOrder = z.object({
  id,
  jobId: id.nullable(),
  distributorAccountId: id,
  status: SupplierOrderStatus,
  externalRef: z.string().nullable(),
  deliverToLocationId: id,
  promisedAt: timestamp.nullable(),
  /** The distributor must confirm by then. */
  confirmBy: timestamp.nullable(),
  /** The tires must be in the hub by then. */
  receiveBy: timestamp.nullable(),
  /** Set when a deadline passed; a tires_late exception is open on the job. */
  lateAt: timestamp.nullable(),
  totalCents: z.number().int(),
  currency: CurrencyCode,
  lines: z.array(SupplierOrderLine),
  version,
  createdAt: timestamp,
});
export type SupplierOrder = z.infer<typeof SupplierOrder>;

export const ListSupplierOrdersQuery = z.object({
  status: SupplierOrderStatus.optional(),
  late: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  /** From the previous page's nextCursor. */
  cursor: z.string().max(200).optional(),
});
export const SupplierOrderPage = z.object({ items: z.array(SupplierOrder), nextCursor: z.string().nullable() });

export const ConfirmSupplierOrderRequest = z.object({
  version,
  /** The distributor's order number. */
  externalRef: text(80),
  promisedAt: timestamp.optional(),
  /** What each tire costs, by product. Lines not listed keep their cost. */
  unitCosts: z.array(z.object({ productId: id, unitCostCents: z.number().int().min(0).max(500_000) })).max(20).default([]),
});

export const ReceiveSupplierOrderRequest = z.object({
  /** What arrived: each item by its catalog product or its barcode (UPC), with how many. */
  items: z
    .array(z.object({ productId: id.optional(), upc: z.string().regex(/^\d{8,14}$/).optional(), quantity: z.number().int().min(1).max(50) }).refine((i) => Boolean(i.productId) !== Boolean(i.upc), 'Give a productId or a upc'))
    .min(1)
    .max(20),
});

/** Tires moved between your own stock locations, e.g. loaded from the hub onto a van for the day. */
export const LoadStockRequest = z
  .object({
    fromLocationId: id,
    toLocationId: id,
    items: z
      .array(
        z
          .object({ productId: id.optional(), upc: z.string().regex(/^\d{8,14}$/).optional(), quantity: z.number().int().min(1).max(50), jobId: id.optional() })
          .refine((i) => Boolean(i.productId) !== Boolean(i.upc), 'Give a productId or a upc'),
      )
      .min(1)
      .max(50),
  })
  .refine((b) => b.fromLocationId !== b.toLocationId, { message: 'Load from one location to another', path: ['toLocationId'] });

export const StockLoad = z.object({
  fromLocationId: id,
  toLocationId: id,
  lines: z.array(z.object({ productId: id, description: z.string(), quantity: z.number().int(), jobId: id.nullable() })),
  units: z.number().int(),
});

export const OnHand = z.object({
  items: z.array(z.object({ locationId: id, productId: id, description: z.string(), quantity: z.number().int() })),
});

// Job exceptions ----------------------------------------------------------

export const JobExceptionCode = z.enum([
  'wrong_tire', 'no_fit', 'lock_key_missing', 'customer_absent', 'unsafe_site', 'weather', 'wheel_damage',
  'van_breakdown', 'running_late', 'tires_late', 'tires_unmatched', 'other',
]);

export const JobException = z.object({
  id,
  jobId: id,
  code: JobExceptionCode,
  status: z.enum(['open', 'resolved', 'dismissed']),
  /** Codes and references only: what happened, never free text about people. */
  details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  createdAt: timestamp,
  resolvedAt: timestamp.nullable(),
  version,
});
export type JobException = z.infer<typeof JobException>;

export const ListExceptionsQuery = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']).default('open'),
  jobId: id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  /** From the previous page's nextCursor. */
  cursor: z.string().max(200).optional(),
});

export const ResolveExceptionRequest = z.object({ version, outcome: z.enum(['resolved', 'dismissed']).default('resolved') });

// Endpoints -------------------------------------------------------------

const orderParams = z.object({ orderId: id });

export const listDistributorAccounts = defineEndpoint({
  operationId: 'listDistributorAccounts',
  method: 'GET',
  path: '/v1/distributor-accounts',
  summary: 'Distributor accounts tires are ordered from',
  tags: ['supply'],
  permission: 'supply.read',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(DistributorAccount) }) },
});

export const createDistributorAccount = defineEndpoint({
  operationId: 'createDistributorAccount',
  method: 'POST',
  path: '/v1/distributor-accounts',
  summary: 'Add a distributor account',
  tags: ['supply'],
  permission: 'org.manage',
  feature: null,
  sideEffects: true,
  request: { body: CreateDistributorAccountRequest },
  response: { status: 201, body: DistributorAccount },
});

export const listStockLocations = defineEndpoint({
  operationId: 'listStockLocations',
  method: 'GET',
  path: '/v1/stock-locations',
  summary: 'Hubs, vans and other places stock is kept',
  tags: ['supply'],
  permission: 'supply.read',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(StockLocation) }) },
});

export const createStockLocation = defineEndpoint({
  operationId: 'createStockLocation',
  method: 'POST',
  path: '/v1/stock-locations',
  summary: 'Add a hub or a van’s stock',
  tags: ['supply'],
  permission: 'supply.order',
  feature: null,
  sideEffects: true,
  request: { body: CreateStockLocationRequest },
  response: { status: 201, body: StockLocation },
});

export const listSupplierOrders = defineEndpoint({
  operationId: 'listSupplierOrders',
  method: 'GET',
  path: '/v1/supplier-orders',
  summary: 'Tire orders, newest first',
  tags: ['supply'],
  permission: 'supply.read',
  feature: null,
  sideEffects: false,
  request: { query: ListSupplierOrdersQuery },
  response: { status: 200, body: SupplierOrderPage },
});

export const getSupplierOrder = defineEndpoint({
  operationId: 'getSupplierOrder',
  method: 'GET',
  path: '/v1/supplier-orders/{orderId}',
  summary: 'One tire order',
  tags: ['supply'],
  permission: 'supply.read',
  feature: null,
  sideEffects: false,
  request: { params: orderParams },
  response: { status: 200, body: SupplierOrder },
});

export const orderTiresForJob = defineEndpoint({
  operationId: 'orderTiresForJob',
  method: 'POST',
  path: '/v1/jobs/{jobId}/supplier-order',
  summary: 'Order a job’s tires now (when auto-ordering is off, or after fixing an unmatched tire)',
  tags: ['supply'],
  permission: 'supply.order',
  feature: null,
  sideEffects: true,
  request: { params: z.object({ jobId: id }) },
  response: { status: 201, body: SupplierOrder },
});

export const confirmSupplierOrder = defineEndpoint({
  operationId: 'confirmSupplierOrder',
  method: 'POST',
  path: '/v1/supplier-orders/{orderId}/confirm',
  summary: 'Record the distributor’s confirmation: order number, promised date, costs',
  tags: ['supply'],
  permission: 'supply.order',
  feature: null,
  sideEffects: true,
  request: { params: orderParams, body: ConfirmSupplierOrderRequest },
  response: { status: 200, body: SupplierOrder },
});

export const receiveSupplierOrder = defineEndpoint({
  operationId: 'receiveSupplierOrder',
  method: 'POST',
  path: '/v1/supplier-orders/{orderId}/receive',
  summary: 'Scan tires in at the hub',
  tags: ['supply'],
  permission: 'supply.receive',
  feature: null,
  sideEffects: true,
  request: { params: orderParams, body: ReceiveSupplierOrderRequest },
  response: { status: 200, body: SupplierOrder },
});

export const cancelSupplierOrder = defineEndpoint({
  operationId: 'cancelSupplierOrder',
  method: 'POST',
  path: '/v1/supplier-orders/{orderId}/cancel',
  summary: 'Cancel a tire order that has not arrived',
  tags: ['supply'],
  permission: 'supply.order',
  feature: null,
  sideEffects: true,
  request: { params: orderParams, body: z.object({ version }) },
  response: { status: 200, body: SupplierOrder },
});

export const getOnHand = defineEndpoint({
  operationId: 'getOnHand',
  method: 'GET',
  path: '/v1/stock/on-hand',
  summary: 'Tires in stock, by location and product',
  tags: ['supply'],
  permission: 'supply.read',
  feature: null,
  sideEffects: false,
  request: { query: z.object({ locationId: id.optional() }) },
  response: { status: 200, body: OnHand },
});

export const listExceptions = defineEndpoint({
  operationId: 'listExceptions',
  method: 'GET',
  path: '/v1/exceptions',
  summary: 'Problems on jobs that need someone: late tires, unmatched tires, and more',
  tags: ['jobs'],
  permission: 'jobs.read',
  feature: null,
  sideEffects: false,
  request: { query: ListExceptionsQuery },
  response: { status: 200, body: z.object({ items: z.array(JobException), nextCursor: z.string().nullable() }) },
});

export const resolveException = defineEndpoint({
  operationId: 'resolveException',
  method: 'POST',
  path: '/v1/exceptions/{exceptionId}/resolve',
  summary: 'Close a job exception',
  tags: ['jobs'],
  permission: 'jobs.manage',
  feature: null,
  sideEffects: true,
  request: { params: z.object({ exceptionId: id }), body: ResolveExceptionRequest },
  response: { status: 200, body: JobException },
});

export const loadStock = defineEndpoint({
  operationId: 'loadStock',
  method: 'POST',
  path: '/v1/supply/loads',
  summary: 'Move tires between your stock locations, e.g. load a van from the hub. Each tire is a stock move.',
  tags: ['supply'],
  permission: 'supply.receive',
  feature: null,
  sideEffects: true,
  request: { body: LoadStockRequest },
  response: { status: 201, body: StockLoad },
});
