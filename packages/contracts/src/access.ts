/**
 * The access vocabulary. Every permission a role can hold and every feature a plan can switch on
 * is listed here, so a typo in an endpoint, a role or a plan fails to compile.
 * Roles and plans themselves are data (core.roles, core.plans); only the words live in code.
 */
export const PERMISSIONS = [
  // Organization and people
  'org.manage',
  'members.manage',
  // Customers and quotes
  'customers.read',
  'customers.manage',
  /** Irreversibly removes a customer's personal details on request. */
  'customers.erase',
  'quotes.create',
  // Pricing (Service Studio)
  'pricing.preview',
  'pricing.publish',
  // Jobs (the lifecycle permissions match jobs.transitions)
  'jobs.read',
  'jobs.book',
  'jobs.assign',
  'jobs.work',
  'jobs.manage',
  'jobs.close',
  // Dispatch and vans
  'dispatch.view',
  'dispatch.manage',
  'vans.manage',
  // Supply
  'supply.read',
  'supply.order',
  'supply.receive',
  // Money
  'money.read',
  'money.capture',
  'money.refund',
  // Intelligence
  'intel.read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const FEATURES = [
  'dispatch_board',
  'service_studio',
  'network_jobs',
  'own_brand_booking',
  'org_units',
  'custom_roles',
  'sso',
  'api_keys',
  'webhooks',
  'dedicated_cell',
] as const;
export type Feature = (typeof FEATURES)[number];

/**
 * Feature flags: switches for work that is built but not yet on for everyone (ADR 0029). Unlike plan
 * features they are not something a company buys; LUGSY turns them on per company, for a share of
 * companies, or for all. The rules are data in core.feature_flags; only the names live in code.
 */
export const FLAGS = [
  /** The office console (apps/console). */
  'console',
  /** The customer booking site (apps/web) for companies with a booking page. */
  'booking_site',
  /** Rule-based suggestions for the office: jobs at risk of running late, tires to reorder. */
  'intel_suggestions',
  /** The booking site picks the vehicle (year, make, model, trim) and shows the tires that fit (ADR 0035). */
  'catalog_vehicle_search',
  /** Wheels and wheel-and-tire packages in the vehicle catalog (ADR 0035). */
  'catalog_wheels',
] as const;
export type Flag = (typeof FLAGS)[number];

/**
 * Who may call an endpoint:
 * - 'public': anyone, no sign-in.
 * - 'authenticated': any signed-in user; no organization selected.
 * - 'member': any active member of the selected organization, whatever their role.
 * - a Permission: a signed-in member of the selected organization whose roles grant it.
 */
export type EndpointPermission = 'public' | 'authenticated' | 'member' | Permission;
export type EndpointScope = 'public' | 'user' | 'org';

export const scopeOf = (permission: EndpointPermission): EndpointScope =>
  permission === 'public' ? 'public' : permission === 'authenticated' ? 'user' : 'org';

/** Header that selects the organization for org-scoped calls. */
export { ORG_HEADER } from './light';
