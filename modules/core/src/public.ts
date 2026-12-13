/**
 * Public interface of the core module. Other modules and apps import ONLY from here.
 * Everything under src/domain, src/app and src/infra is private to this module.
 * Test doubles live in src/testing.ts (@lugsy/core/testing) and may be imported only by tests.
 */
export { entitled, planFromRow, type Plan, type Feature } from './domain/entitlements';
export { ORGANIZATION_KINDS, type OrganizationKind } from './domain/organization';
export { authorize, type Principal, type AccessDenial } from './domain/principal';
export { STANDARD_PLANS, STANDARD_ROLES } from './domain/standard-access';
export { decodeCursor, encodeCursor } from './domain/cursor';
export { requestContextSql, isUuid, type RequestContext } from './app/request-context';
export type {
  Tenancy,
  UserScope,
  OrgScope,
  Tx,
  AccessResult,
  IdempotencyStore,
  IdempotencyClaim,
  StoredResponse,
  UserProfile,
  MembershipSummary,
} from './app/tenancy';
export { emit, type ActorKind } from './app/events';
export { redactStoredResponses } from './app/idempotency-redaction';
export { memberCan, membersWithPermission, memberDisplayName, memberDisplayNames } from './app/members';
export { lockFor } from './app/locks';
export { currentOrgFlags, organizationProfile, orgsWithFlag, type OrganizationProfile } from './app/organization-profile';
export { inServiceArea } from './app/zones';
export { createPgTenancy, type PgPool, type PgClient, type PgTenancyOptions } from './infra/pg-tenancy';
export { databaseTls, databaseTlsProblem, isDeployed, normalisePem, pgPoolOptions, readCaSetting, readPasswordSetting, urlHasPassword, type DatabaseTls, type PgConnectionOptions, type PgPoolOptions } from './infra/pg-connection';
export { createPgWorkerDb, type WorkerDb, type ClaimedEvent, type PurgeResult, type Backlog } from './infra/pg-worker';
export {
  createOrganization,
  getOrganization,
  updateOrganization,
  listRoles,
  listMembers,
  updateMember,
  listInvitations,
  invitationForMessage,
  createInvitation,
  revokeInvitation,
  myInvitations,
  answerInvitation,
  type CreateOrganizationResult,
  type OrganizationView,
  type UpdateOrganizationResult,
  type RoleView,
  type MemberView,
  type UpdateMemberResult,
  type InvitationView,
  type CreateInvitationResult,
  type RevokeInvitationResult,
  type MyInvitationView,
} from './app/organizations';
