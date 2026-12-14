import { z } from 'zod';
import { CurrencyCode } from '../money';
import { defineEndpoint } from './endpoint';

const id = z.uuid();
const cents = z.number().int();

export const QuoteStatus = z.enum(['open', 'accepted', 'expired', 'void']);

export const QuoteLineView = z.object({
  kind: z.enum(['tire', 'wheel', 'service', 'fee', 'discount', 'tax']),
  code: z.string(),
  description: z.string(),
  quantity: z.number(),
  unitCents: cents,
  totalCents: cents,
  tireProductId: id.nullable(),
});

/** A priced quote. It records exactly which price list version and engine priced it. */
export const Quote = z.object({
  id,
  customerId: id,
  vehicleId: id.nullable(),
  status: QuoteStatus,
  currency: CurrencyCode,
  lines: z.array(QuoteLineView),
  subtotalCents: cents,
  taxCents: cents,
  totalCents: cents,
  expiresAt: z.iso.datetime(),
  pricedWith: z.object({ ruleSetId: id, ruleSetNumber: z.number().int().positive(), engineVersion: z.string() }),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
});
export type Quote = z.infer<typeof Quote>;

export const CreateQuoteRequest = z.object({
  customerId: id,
  /** Must be one of the customer's current vehicles. */
  vehicleId: id.optional(),
  tire: z.object({
    /** What the customer sees, e.g. "Michelin Defender2 225/65R17". */
    description: z.string().trim().min(3).max(120),
    /** Selling price per tire. Live distributor pricing replaces manual entry in a later step. */
    unitPriceCents: z.number().int().min(0).max(500_000),
    /** The tire in the shared catalog, when known. */
    productId: id.optional(),
  }),
  tireCount: z.number().int().min(1).max(6),
});

export const ListQuotesQuery = z.object({
  customerId: id,
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: id.optional(),
});
export const QuotePage = z.object({ items: z.array(Quote), nextCursor: id.nullable() });

export const QuoteDecisionRequest = z.object({ version: z.number().int().positive() });
const QuoteParams = z.object({ quoteId: id });

export const createQuote = defineEndpoint({
  operationId: 'createQuote',
  method: 'POST',
  path: '/v1/quotes',
  summary: 'Price a tire job for a customer with the published price list',
  tags: ['quotes'],
  permission: 'quotes.create',
  feature: null,
  sideEffects: true,
  request: { body: CreateQuoteRequest },
  response: { status: 201, body: Quote },
});

export const getQuote = defineEndpoint({
  operationId: 'getQuote',
  method: 'GET',
  path: '/v1/quotes/{quoteId}',
  summary: 'A quote with its lines and what priced it',
  tags: ['quotes'],
  permission: 'customers.read',
  feature: null,
  sideEffects: false,
  request: { params: QuoteParams },
  response: { status: 200, body: Quote },
});

export const listQuotes = defineEndpoint({
  operationId: 'listQuotes',
  method: 'GET',
  path: '/v1/quotes',
  summary: 'A customer’s quotes, newest first',
  tags: ['quotes'],
  permission: 'customers.read',
  feature: null,
  sideEffects: false,
  request: { query: ListQuotesQuery },
  response: { status: 200, body: QuotePage },
});

export const acceptQuote = defineEndpoint({
  operationId: 'acceptQuote',
  method: 'POST',
  path: '/v1/quotes/{quoteId}/accept',
  summary: 'The customer accepted the quote. Expired or void quotes cannot be accepted.',
  tags: ['quotes'],
  permission: 'quotes.create',
  feature: null,
  sideEffects: true,
  request: { params: QuoteParams, body: QuoteDecisionRequest },
  response: { status: 200, body: Quote },
});

export const voidQuote = defineEndpoint({
  operationId: 'voidQuote',
  method: 'POST',
  path: '/v1/quotes/{quoteId}/void',
  summary: 'Withdraw an open quote',
  tags: ['quotes'],
  permission: 'quotes.create',
  feature: null,
  sideEffects: true,
  request: { params: QuoteParams, body: QuoteDecisionRequest },
  response: { status: 200, body: Quote },
});
