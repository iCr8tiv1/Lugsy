import { PERMISSIONS, type Feature, type Permission } from '@lugsy/contracts';
import type { PlanEntitlements } from './entitlements';

/**
 * Standard roles and plans every organization starts with. Migration 0005 seeds exactly these rows;
 * the database test suite fails if the seed and this file ever differ. Organizations with the
 * custom_roles feature add their own roles on top (same key = their version wins).
 */
export const STANDARD_ROLES: ReadonlyArray<{ key: string; name: string; permissions: readonly Permission[] }> = [
  { key: 'owner', name: 'Owner', permissions: PERMISSIONS },
  {
    key: 'manager',
    name: 'Manager',
    permissions: [
      'members.manage', 'customers.read', 'customers.manage', 'quotes.create', 'pricing.preview', 'pricing.publish',
      'jobs.read', 'jobs.book', 'jobs.assign', 'jobs.work', 'jobs.manage', 'jobs.close',
      'dispatch.view', 'dispatch.manage', 'vans.manage', 'supply.read', 'supply.order', 'supply.receive',
      'money.read', 'money.capture', 'intel.read',
    ],
  },
  {
    key: 'dispatcher',
    name: 'Dispatcher',
    permissions: [
      'customers.read', 'customers.manage', 'quotes.create', 'jobs.read', 'jobs.book', 'jobs.assign', 'jobs.manage',
      'dispatch.view', 'dispatch.manage', 'supply.read', 'supply.order',
    ],
  },
  {
    key: 'technician',
    name: 'Technician',
    // No customers.read: technicians see a customer only through a job assigned to them (migration 0013).
    permissions: ['jobs.read', 'jobs.work', 'supply.read', 'supply.receive', 'money.capture'],
  },
  { key: 'bookkeeper', name: 'Bookkeeper', permissions: ['customers.read', 'jobs.read', 'money.read', 'money.refund'] },
];

const ALL_FEATURES: Feature[] = [
  'dispatch_board', 'service_studio', 'network_jobs', 'own_brand_booking', 'org_units',
  'custom_roles', 'sso', 'api_keys', 'webhooks', 'dedicated_cell',
];

export const STANDARD_PLANS: ReadonlyArray<{ key: string; name: string; entitlements: PlanEntitlements }> = [
  { key: 'solo', name: 'Solo', entitlements: { features: ['service_studio'], limits: { max_vans: 1, max_seats: 2, api_rpm: 120 } } },
  {
    key: 'fleet',
    name: 'Fleet',
    entitlements: {
      features: ['service_studio', 'dispatch_board', 'own_brand_booking', 'org_units'],
      limits: { max_vans: 25, max_seats: 50, api_rpm: 600 },
    },
  },
  {
    key: 'network_partner',
    name: 'Network partner',
    entitlements: { features: ['service_studio', 'dispatch_board', 'network_jobs'], limits: { max_vans: 10, max_seats: 20, api_rpm: 300 } },
  },
  {
    key: 'enterprise',
    name: 'Enterprise',
    entitlements: { features: ALL_FEATURES, limits: { max_vans: 100000, max_seats: 1000000, api_rpm: 6000 } },
  },
];
