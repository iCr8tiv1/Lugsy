import { z } from 'zod';

/** Money is always integer minor units (cents) plus an ISO 4217 currency. */
/** An ISO 4217 code in capitals: USD, CAD, EUR. */
export const CurrencyCode = z.string().regex(/^[A-Z]{3}$/, 'Use a three-letter currency code in capitals, e.g. USD');

export const Money = z.object({
  amountCents: z.number().int(),
  currency: CurrencyCode,
});
export type Money = z.infer<typeof Money>;
