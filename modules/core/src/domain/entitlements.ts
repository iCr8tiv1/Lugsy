import { z } from 'zod';
import { FEATURES, type Feature } from '@lugsy/contracts';

export type { Feature };

/**
 * Plans switch capabilities on. Code checks features through entitled(), never by plan name.
 * Plans are data in core.plans; this is their parsed form.
 */
export interface Plan {
  key: string;
  features: readonly Feature[];
  limits: { maxVans: number; maxSeats: number; apiRequestsPerMinute: number };
}

export function entitled(plan: Plan, feature: Feature): boolean {
  return plan.features.includes(feature);
}

/** The stored shape of core.plans.entitlements. */
export const PlanEntitlements = z.object({
  features: z.array(z.enum(FEATURES)).default([]),
  limits: z.object({
    max_vans: z.number().int().min(0),
    max_seats: z.number().int().min(1),
    api_rpm: z.number().int().min(1),
  }),
});
export type PlanEntitlements = z.infer<typeof PlanEntitlements>;

/** Parses a plan row. Throws on a malformed plan: a broken plan must never grant or deny silently. */
export function planFromRow(key: string, entitlements: unknown): Plan {
  const e = PlanEntitlements.parse(entitlements);
  return {
    key,
    features: e.features,
    limits: { maxVans: e.limits.max_vans, maxSeats: e.limits.max_seats, apiRequestsPerMinute: e.limits.api_rpm },
  };
}
