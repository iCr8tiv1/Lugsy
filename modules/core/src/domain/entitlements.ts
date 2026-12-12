/**
 * Plans switch capabilities on. Code checks features through entitled(), never by plan name.
 */
export type Feature =
  | 'dispatch_board'
  | 'service_studio'
  | 'network_jobs'
  | 'own_brand_booking'
  | 'org_units'
  | 'custom_roles'
  | 'sso'
  | 'api_keys'
  | 'webhooks'
  | 'dedicated_cell';

export interface Plan {
  key: string;
  features: readonly Feature[];
  limits: { maxVans: number; maxSeats: number; apiRequestsPerMinute: number };
}

export function entitled(plan: Plan, feature: Feature): boolean {
  return plan.features.includes(feature);
}
