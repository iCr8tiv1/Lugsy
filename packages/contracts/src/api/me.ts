import { z } from 'zod';
import { FEATURES, FLAGS, PERMISSIONS } from '../access';
import { defineEndpoint } from './endpoint';

export const MyOrganization = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.string(),
  /** Role keys the user holds in this organization, e.g. owner, dispatcher, technician. */
  roles: z.array(z.string()),
  planKey: z.string(),
  timeZone: z.string(),
  currency: z.string(),
  /** Feature flags on for this organization (ADR 0029). Apps hide what is not on. */
  flags: z.array(z.enum(FLAGS)),
});
export type MyOrganization = z.infer<typeof MyOrganization>;

export const Me = z.object({
  user: z.object({ id: z.uuid(), email: z.string().nullable(), displayName: z.string() }),
  /** Active organizations the user belongs to. Pass one as the Lugsy-Org-Id header on org-scoped calls. */
  organizations: z.array(MyOrganization),
});
export type Me = z.infer<typeof Me>;

export const getMe = defineEndpoint({
  operationId: 'getMe',
  method: 'GET',
  path: '/v1/me',
  summary: 'The signed-in user and the organizations they can act for',
  tags: ['identity'],
  permission: 'authenticated',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: Me },
});

/** What the caller may do in the selected organization: their permissions, plan features and flags. */
export const MyAccess = z.object({
  orgId: z.uuid(),
  roles: z.array(z.string()),
  /** Permissions known to this build; custom roles' other words are left out. */
  permissions: z.array(z.enum(PERMISSIONS)),
  features: z.array(z.enum(FEATURES)),
  flags: z.array(z.enum(FLAGS)),
});
export type MyAccess = z.infer<typeof MyAccess>;

export const getMyAccess = defineEndpoint({
  operationId: 'getMyAccess',
  method: 'GET',
  path: '/v1/me/access',
  summary: 'What you may do in the selected organization, so apps show only what works',
  tags: ['identity'],
  permission: 'member',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: MyAccess },
});
