import { endpoints, FLAGS, type Flag, type MyOrganization } from '@lugsy/contracts';
import {
  answerInvitation,
  createInvitation,
  createOrganization,
  getOrganization,
  listInvitations,
  listMembers,
  listRoles,
  myInvitations,
  revokeInvitation,
  updateMember,
  updateOrganization,
  type MembershipSummary,
} from '@lugsy/core';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

export const toMyOrganization = (o: MembershipSummary): MyOrganization => ({
  id: o.orgId,
  name: o.name,
  kind: o.kind,
  roles: o.roleKeys,
  planKey: o.planKey,
  timeZone: o.timeZone,
  currency: o.currency,
  // Only flags this build knows; a flag added in the database before the code ships is left out.
  flags: o.flags.filter((f): f is Flag => (FLAGS as readonly string[]).includes(f)),
});

const beyondYourRoles = () =>
  new ApiError(403, 'member.beyond_your_roles', 'You cannot give or change roles with more access than your own', 'Ask an owner to make this change.');
const unknownRole = (roles: string[]) => new ApiError(422, 'member.unknown_role', 'No such role in this organization', roles.join(', '));
const seatLimit = () => new ApiError(409, 'member.seat_limit', 'Every seat on the plan is taken', 'Remove someone, withdraw an invitation, or change plan.');
const noSuchInvitation = () => new ApiError(404, 'invitation.not_found', 'No invitation for you here', 'It may have expired, been withdrawn or been answered already.');

/** Organizations: sign-up, settings, members, roles and invitations. */
export function organizationRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.createOrganization, async ({ body }, ctx) => {
    const scope = ctx.user();
    if (!(await scope.profile())) throw new ApiError(403, 'auth.no_profile', 'This sign-in has no LUGSY profile yet');
    const r = await createOrganization(scope.tx, body, ctx.idempotencyKey ?? '');
    if (r.ok) return toMyOrganization(r.organization);
    if (r.reason === 'bad_time_zone') throw new ApiError(422, 'organization.bad_time_zone', 'Unknown time zone', 'Use an IANA time zone such as America/New_York.');
    throw new ApiError(409, 'organization.limit_reached', 'You have created the most organizations allowed', 'Ask LUGSY support if you need more.');
  });

  route(endpoints.getOrganization, async (_input, ctx) => getOrganization(ctx.org().tx));

  route(endpoints.updateOrganization, async ({ body }, ctx) => {
    const r = await updateOrganization(ctx.org().tx, body);
    if (r.ok) return r.organization;
    if (r.reason === 'bad_time_zone') throw new ApiError(422, 'organization.bad_time_zone', 'Unknown time zone', 'Use an IANA time zone such as America/New_York.');
    throw new ApiError(409, 'organization.version_conflict', 'Someone else changed the organization', `Current version is ${r.currentVersion}. Reload and try again.`);
  });

  route(endpoints.listMembers, async (_input, ctx) => ({ items: await listMembers(ctx.org().tx) }));

  route(endpoints.listRoles, async (_input, ctx) => ({ items: await listRoles(ctx.org().tx) }));

  route(endpoints.updateMember, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await updateMember(tx, principal, params.userId, body);
    if (r.ok) return r.member;
    switch (r.reason) {
      case 'not_found':
        throw new ApiError(404, 'member.not_found', 'No such member');
      case 'beyond_your_roles':
        throw beyondYourRoles();
      case 'unknown_role':
        throw unknownRole(r.roles);
      case 'last_owner':
        throw new ApiError(409, 'member.last_owner', 'The organization needs at least one active owner', 'Make someone else an owner first.');
      case 'cannot_change_own_status':
        throw new ApiError(409, 'member.own_status', 'You cannot suspend or remove yourself', 'Ask another owner or manager.');
      case 'seat_limit':
        throw seatLimit();
      case 'version_conflict':
        throw new ApiError(409, 'member.version_conflict', 'Someone else changed this member', `Current version is ${r.currentVersion}. Reload and try again.`);
    }
  });

  route(endpoints.listInvitations, async (_input, ctx) => ({ items: await listInvitations(ctx.org().tx) }));

  route(endpoints.createInvitation, async ({ body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await createInvitation(tx, principal, body);
    if (r.ok) return r.invitation;
    switch (r.reason) {
      case 'beyond_your_roles':
        throw beyondYourRoles();
      case 'unknown_role':
        throw unknownRole(r.roles);
      case 'already_member':
        throw new ApiError(409, 'invitation.already_member', 'That person is already a member');
      case 'already_invited':
        throw new ApiError(409, 'invitation.already_invited', 'That address already has a pending invitation', 'Withdraw it first to send different roles.');
      case 'seat_limit':
        throw seatLimit();
    }
  });

  route(endpoints.revokeInvitation, async ({ params }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await revokeInvitation(tx, principal, params.invitationId);
    if (r.ok) return r.invitation;
    if (r.reason === 'not_found') throw new ApiError(404, 'invitation.not_found', 'No such invitation');
    if (r.reason === 'beyond_your_roles') throw beyondYourRoles();
    throw new ApiError(409, 'invitation.not_pending', `This invitation is already ${r.status}`);
  });

  route(endpoints.listMyInvitations, async (_input, ctx) => {
    if (!ctx.verifiedEmail) return { emailVerified: false, items: [] };
    return { emailVerified: true, items: await myInvitations(ctx.user().tx, ctx.verifiedEmail) };
  });

  route(endpoints.acceptInvitation, async ({ params }, ctx) => {
    if (!ctx.verifiedEmail) throw noSuchInvitation();
    const scope = ctx.user();
    const orgId = await answerInvitation(scope.tx, params.invitationId, ctx.verifiedEmail, true);
    if (!orgId) throw noSuchInvitation();
    const org = (await scope.organizations()).find((o) => o.orgId === orgId);
    if (!org) throw new Error('accepted organization is not visible to its new member');
    return toMyOrganization(org);
  });

  route(endpoints.declineInvitation, async ({ params }, ctx) => {
    if (!ctx.verifiedEmail) throw noSuchInvitation();
    const orgId = await answerInvitation(ctx.user().tx, params.invitationId, ctx.verifiedEmail, false);
    if (!orgId) throw noSuchInvitation();
    return { id: params.invitationId, status: 'declined' as const };
  });
}
