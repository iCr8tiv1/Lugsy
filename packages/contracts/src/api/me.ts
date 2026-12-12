import { z } from 'zod';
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
