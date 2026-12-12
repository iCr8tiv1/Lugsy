import { z } from 'zod';

/** Money is always integer minor units (cents) plus an ISO 4217 currency. */
export const Money = z.object({
  amountCents: z.number().int(),
  currency: z.string().length(3).toUpperCase(),
});
export type Money = z.infer<typeof Money>;
