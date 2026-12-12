import { z } from 'zod';
import { CurrencyCode } from '../money';
import { defineEndpoint } from './endpoint';
import { MyOrganization } from './me';

const id = z.uuid();
const timestamp = z.iso.datetime();
const version = z.number().int().positive();
const RoleKey = z.string().regex(/^[a-z][a-z_]{1,39}$/, 'A role key such as owner, dispatcher or technician');
const RoleKeys = z.array(RoleKey).min(1).max(5).refine((keys) => new Set(keys).size === keys.length, 'List each role once');
/** IANA time zone, e.g. America/New_York. The database checks it against its own list. */
const TimeZone = z.string().regex(/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$|^UTC$/, 'Use an IANA time zone such as America/New_York');

// Organizations ----------------------------------------------------------

export const OrganizationKindForSignup = z.enum(['solo_operator', 'fleet_operator']);

export const CreateOrganizationRequest = z.object({
  name: z.string().trim().min(2).max(120),
  /** A one-person shop or a company with a fleet. Solo starts on the Solo plan, fleet on Fleet. */
  kind: OrganizationKindForSignup,
  timeZone: TimeZone,
  currency: CurrencyCode.default('USD'),
});

export const Organization = z.object({
  id,
  name: z.string(),
  kind: z.string(),
  planKey: z.string(),
  timeZone: z.string(),
  currency: CurrencyCode,
  version,
});
export type Organization = z.infer<typeof Organization>;

export const UpdateOrganizationRequest = z
  .object({ version, name: z.string().trim().min(2).max(120).optional(), timeZone: TimeZone.optional() })
  .refine((p) => p.name !== undefined || p.timeZone !== undefined, 'Change the name or the time zone');

// Members and roles -----------------------------------------------------

export const MemberStatus = z.enum(['active', 'suspended', 'removed']);

export const Member = z.object({
  userId: id,
  name: z.string(),
  email: z.string().nullable(),
  roleKeys: z.array(z.string()),
  status: z.enum(['invited', 'active', 'suspended', 'removed']),
  version,
  joinedAt: timestamp,
});
export type Member = z.infer<typeof Member>;

export const UpdateMemberRequest = z
  .object({ version, roleKeys: RoleKeys.optional(), status: MemberStatus.optional() })
  .refine((p) => p.roleKeys !== undefined || p.status !== undefined, 'Change the roles or the status');

export const Role = z.object({
  key: z.string(),
  name: z.string(),
  permissions: z.array(z.string()),
  /** True for the standard roles every organization has; false for the organization's own. */
  standard: z.boolean(),
});

// Invitations -------------------------------------------------------------

export const Invitation = z.object({
  id,
  email: z.string(),
  roleKeys: z.array(z.string()),
  status: z.enum(['pending', 'accepted', 'declined', 'revoked']),
  /** True once a pending invitation has passed its expiry. */
  expired: z.boolean(),
  expiresAt: timestamp,
  createdAt: timestamp,
});
export type Invitation = z.infer<typeof Invitation>;

export const CreateInvitationRequest = z.object({
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  roleKeys: RoleKeys,
});

export const MyInvitation = z.object({
  id,
  organization: z.object({ id, name: z.string() }),
  roleKeys: z.array(z.string()),
  expiresAt: timestamp,
});

export const MyInvitations = z.object({
  /** False when the identity provider has not verified the signed-in email; no invitations show until it has. */
  emailVerified: z.boolean(),
  items: z.array(MyInvitation),
});

const invitationParams = z.object({ invitationId: id });

// Endpoints -------------------------------------------------------------

export const createOrganization = defineEndpoint({
  operationId: 'createOrganization',
  method: 'POST',
  path: '/v1/organizations',
  summary: 'Create a company; the signed-in person becomes its owner',
  tags: ['organizations'],
  permission: 'authenticated',
  feature: null,
  sideEffects: true,
  request: { body: CreateOrganizationRequest },
  response: { status: 201, body: MyOrganization },
});

export const getOrganization = defineEndpoint({
  operationId: 'getOrganization',
  method: 'GET',
  path: '/v1/organization',
  summary: 'The selected organization’s name, plan, time zone and currency',
  tags: ['organizations'],
  permission: 'org.manage',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: Organization },
});

export const updateOrganization = defineEndpoint({
  operationId: 'updateOrganization',
  method: 'PATCH',
  path: '/v1/organization',
  summary: 'Rename the organization or change its time zone',
  tags: ['organizations'],
  permission: 'org.manage',
  feature: null,
  sideEffects: true,
  request: { body: UpdateOrganizationRequest },
  response: { status: 200, body: Organization },
});

export const listMembers = defineEndpoint({
  operationId: 'listMembers',
  method: 'GET',
  path: '/v1/members',
  summary: 'People in the organization, their roles and status',
  tags: ['organizations'],
  permission: 'members.manage',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(Member) }) },
});

export const updateMember = defineEndpoint({
  operationId: 'updateMember',
  method: 'PATCH',
  path: '/v1/members/{userId}',
  summary: 'Change a member’s roles, or suspend, restore or remove them',
  tags: ['organizations'],
  permission: 'members.manage',
  feature: null,
  sideEffects: true,
  request: { params: z.object({ userId: id }), body: UpdateMemberRequest },
  response: { status: 200, body: Member },
});

export const listRoles = defineEndpoint({
  operationId: 'listRoles',
  method: 'GET',
  path: '/v1/roles',
  summary: 'Roles that can be given in this organization',
  tags: ['organizations'],
  permission: 'members.manage',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(Role) }) },
});

export const listInvitations = defineEndpoint({
  operationId: 'listInvitations',
  method: 'GET',
  path: '/v1/invitations',
  summary: 'Invitations sent by the organization',
  tags: ['organizations'],
  permission: 'members.manage',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: z.object({ items: z.array(Invitation) }) },
});

export const createInvitation = defineEndpoint({
  operationId: 'createInvitation',
  method: 'POST',
  path: '/v1/invitations',
  summary: 'Invite someone by email with chosen roles',
  tags: ['organizations'],
  permission: 'members.manage',
  feature: null,
  sideEffects: true,
  request: { body: CreateInvitationRequest },
  response: { status: 201, body: Invitation },
});

export const revokeInvitation = defineEndpoint({
  operationId: 'revokeInvitation',
  method: 'POST',
  path: '/v1/invitations/{invitationId}/revoke',
  summary: 'Withdraw a pending invitation',
  tags: ['organizations'],
  permission: 'members.manage',
  feature: null,
  sideEffects: true,
  request: { params: invitationParams },
  response: { status: 200, body: Invitation },
});

export const listMyInvitations = defineEndpoint({
  operationId: 'listMyInvitations',
  method: 'GET',
  path: '/v1/me/invitations',
  summary: 'Invitations waiting for the signed-in person’s verified email',
  tags: ['identity'],
  permission: 'authenticated',
  feature: null,
  sideEffects: false,
  request: {},
  response: { status: 200, body: MyInvitations },
});

export const acceptInvitation = defineEndpoint({
  operationId: 'acceptInvitation',
  method: 'POST',
  path: '/v1/me/invitations/{invitationId}/accept',
  summary: 'Join the organization that sent the invitation',
  tags: ['identity'],
  permission: 'authenticated',
  feature: null,
  sideEffects: true,
  request: { params: invitationParams },
  response: { status: 200, body: MyOrganization },
});

export const declineInvitation = defineEndpoint({
  operationId: 'declineInvitation',
  method: 'POST',
  path: '/v1/me/invitations/{invitationId}/decline',
  summary: 'Turn an invitation down',
  tags: ['identity'],
  permission: 'authenticated',
  feature: null,
  sideEffects: true,
  request: { params: invitationParams },
  response: { status: 200, body: z.object({ id, status: z.literal('declined') }) },
});
