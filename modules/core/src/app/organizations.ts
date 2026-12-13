import { permissionsFor, type Principal } from '../domain/principal';
import { emit } from './events';
import { lockFor } from './locks';
import type { MembershipSummary, Tx } from './tenancy';

/*
 * Organizations people create, the members in them, and invitations by email. Two rules hold
 * everywhere: nobody can give or take away more power than they hold themselves, and every
 * organization keeps at least one active owner (the database enforces the second too).
 */

const INVITATION_DAYS = 14;

// Sign-up ---------------------------------------------------------------

export type CreateOrganizationResult =
  | { ok: true; organization: MembershipSummary }
  | { ok: false; reason: 'limit_reached' | 'bad_time_zone' };

/**
 * Creates an organization with the signed-in person as its owner, in one step. Runs in the user
 * context (no organization yet). The same creation key returns the same organization.
 */
export async function createOrganization(
  tx: Tx,
  input: { name: string; kind: 'solo_operator' | 'fleet_operator'; timeZone: string; currency: string },
  creationKey: string,
): Promise<CreateOrganizationResult> {
  let orgId: string;
  try {
    const { rows } = await tx.query<{ id: string }>('select core.create_organization($1, $2, $3, $4, $5) as id', [input.name, input.kind, input.timeZone, input.currency, creationKey]);
    orgId = rows[0]?.id ?? '';
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'LG013') return { ok: false, reason: 'limit_reached' };
    if (code === 'LG012') return { ok: false, reason: 'bad_time_zone' };
    throw e;
  }
  const { rows } = await tx.query<{ id: string; name: string; kind: string; role_keys: string[]; plan_key: string; time_zone: string; currency: string; flags: string[] }>(
    `select o.id, o.name, o.kind, m.role_keys, p.key as plan_key, o.time_zone, o.currency, core.flags_for_org(o.id) as flags
       from core.organizations o join core.plans p on p.id = o.plan_id
       join core.memberships m on m.org_id = o.id and m.user_id = (select core.current_user_id())
      where o.id = $1`,
    [orgId],
  );
  const r = rows[0];
  if (!r) throw new Error('the new organization is not visible to its creator');
  return { ok: true, organization: { orgId: r.id, name: r.name, kind: r.kind, roleKeys: r.role_keys, planKey: r.plan_key, timeZone: r.time_zone, currency: r.currency, flags: r.flags } };
}

// The organization ------------------------------------------------------

export interface OrganizationView {
  id: string;
  name: string;
  kind: string;
  planKey: string;
  timeZone: string;
  currency: string;
  version: number;
}

type OrgRow = { id: string; name: string; kind: string; plan_key: string; time_zone: string; currency: string; version: number };
const toOrg = (r: OrgRow): OrganizationView => ({ id: r.id, name: r.name, kind: r.kind, planKey: r.plan_key, timeZone: r.time_zone, currency: r.currency, version: r.version });
const ORG_SELECT = `select o.id, o.name, o.kind, p.key as plan_key, o.time_zone, o.currency, o.version
                      from core.organizations o join core.plans p on p.id = o.plan_id where o.id = (select core.current_org_id())`;

export async function getOrganization(tx: Tx): Promise<OrganizationView> {
  const { rows } = await tx.query<OrgRow>(ORG_SELECT);
  if (!rows[0]) throw new Error('no organization in context');
  return toOrg(rows[0]);
}

export type UpdateOrganizationResult =
  | { ok: true; organization: OrganizationView }
  | { ok: false; reason: 'bad_time_zone' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

export async function updateOrganization(tx: Tx, patch: { version: number; name?: string | undefined; timeZone?: string | undefined }): Promise<UpdateOrganizationResult> {
  if (patch.timeZone) {
    const known = await tx.query<{ ok: boolean }>('select exists (select 1 from pg_catalog.pg_timezone_names where name = $1) as ok', [patch.timeZone]);
    if (!known.rows[0]?.ok) return { ok: false, reason: 'bad_time_zone' };
  }
  const { rows } = await tx.query<{ id: string }>(
    `update core.organizations set name = coalesce($2, name), time_zone = coalesce($3, time_zone)
      where id = (select core.current_org_id()) and version = $1 returning id`,
    [patch.version, patch.name ?? null, patch.timeZone ?? null],
  );
  const current = await getOrganization(tx);
  if (!rows[0]) return { ok: false, reason: 'version_conflict', currentVersion: current.version };
  const changed = [...(patch.name !== undefined ? ['name' as const] : []), ...(patch.timeZone !== undefined ? ['time_zone' as const] : [])];
  await emit(tx, 'organization.updated', { type: 'organization', id: current.id }, { orgId: current.id, changed });
  return { ok: true, organization: current };
}

// Roles -------------------------------------------------------------------

export interface RoleView {
  key: string;
  name: string;
  permissions: string[];
  standard: boolean;
}

/** Roles visible in this organization: the standard ones, overridden by the organization's own with the same key. */
export async function listRoles(tx: Tx): Promise<RoleView[]> {
  const { rows } = await tx.query<{ org_id: string | null; key: string; name: string; permissions: string[] }>('select org_id, key, name, permissions from core.roles order by key, org_id nulls first');
  const byKey = new Map<string, RoleView>();
  for (const r of rows) byKey.set(r.key, { key: r.key, name: r.name, permissions: r.permissions, standard: r.org_id === null });
  return [...byKey.values()];
}

async function permissionsOfRoles(tx: Tx, roleKeys: readonly string[]): Promise<{ unknown: string[]; permissions: Set<string> }> {
  const { rows } = await tx.query<{ org_id: string | null; key: string; permissions: string[] }>('select org_id, key, permissions from core.roles where key = any($1::text[])', [roleKeys]);
  const known = new Set(rows.map((r) => r.key));
  return {
    unknown: roleKeys.filter((k) => !known.has(k)),
    permissions: permissionsFor([...roleKeys], rows.map((r) => ({ orgId: r.org_id, key: r.key, permissions: r.permissions }))),
  };
}

/** Whether the caller holds every permission these roles would give. Nobody grants more than they have. */
async function withinCallerPower(tx: Tx, caller: Principal, roleKeys: readonly string[]): Promise<{ ok: true } | { ok: false; reason: 'unknown_role'; roles: string[] } | { ok: false; reason: 'beyond_your_roles' }> {
  const { unknown, permissions } = await permissionsOfRoles(tx, roleKeys);
  if (unknown.length > 0) return { ok: false, reason: 'unknown_role', roles: unknown };
  for (const p of permissions) if (!caller.permissions.has(p)) return { ok: false, reason: 'beyond_your_roles' };
  return { ok: true };
}

// Members -----------------------------------------------------------------

export interface MemberView {
  userId: string;
  name: string;
  email: string | null;
  roleKeys: string[];
  status: 'invited' | 'active' | 'suspended' | 'removed';
  version: number;
  joinedAt: string;
}

type MemberRow = { user_id: string; display_name: string; email: string | null; role_keys: string[]; status: MemberView['status']; version: number; created_at: Date };
const toMember = (r: MemberRow): MemberView => ({
  userId: r.user_id, name: r.display_name, email: r.email, roleKeys: r.role_keys, status: r.status, version: r.version, joinedAt: r.created_at.toISOString(),
});
const MEMBER_SELECT = `select m.user_id, u.display_name, u.email, m.role_keys, m.status, m.version, m.created_at
                         from core.memberships m join core.users u on u.id = m.user_id`;

export async function listMembers(tx: Tx): Promise<MemberView[]> {
  const { rows } = await tx.query<MemberRow>(`${MEMBER_SELECT} where m.status <> 'removed' order by u.display_name, m.user_id`);
  return rows.map(toMember);
}

/** Seats in use: active members plus invitations still pending. */
async function seatsLeft(tx: Tx, caller: Principal): Promise<number> {
  const { rows } = await tx.query<{ used: number }>(
    `select (select count(*)::int from core.memberships where status = 'active')
          + (select count(*)::int from core.invitations where status = 'pending' and expires_at > now()) as used`,
  );
  return caller.plan.limits.maxSeats - (rows[0]?.used ?? 0);
}

export type UpdateMemberResult =
  | { ok: true; member: MemberView }
  | { ok: false; reason: 'not_found' | 'beyond_your_roles' | 'last_owner' | 'cannot_change_own_status' | 'seat_limit' }
  | { ok: false; reason: 'unknown_role'; roles: string[] }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

/**
 * Changes a member's roles or status. The caller must already hold every permission of the member's
 * current roles and of the new ones, so a manager cannot touch an owner or make anyone an owner.
 */
export async function updateMember(
  tx: Tx,
  caller: Principal,
  userId: string,
  patch: { version: number; roleKeys?: string[] | undefined; status?: 'active' | 'suspended' | 'removed' | undefined },
): Promise<UpdateMemberResult> {
  await lockFor(tx, 'members', 'all');
  const { rows } = await tx.query<MemberRow>(`${MEMBER_SELECT} where m.user_id = $1 for update of m`, [userId]);
  const current = rows[0];
  if (!current || current.status === 'invited') return { ok: false, reason: 'not_found' };
  if (current.version !== patch.version) return { ok: false, reason: 'version_conflict', currentVersion: current.version };
  if (patch.status && patch.status !== current.status && userId === caller.userId) return { ok: false, reason: 'cannot_change_own_status' };

  const theirs = await withinCallerPower(tx, caller, current.role_keys);
  if (!theirs.ok) return { ok: false, reason: 'beyond_your_roles' };
  if (patch.roleKeys) {
    const next = await withinCallerPower(tx, caller, patch.roleKeys);
    if (!next.ok) return next;
  }
  if (patch.status === 'active' && current.status !== 'active' && (await seatsLeft(tx, caller)) <= 0) return { ok: false, reason: 'seat_limit' };

  let updated: MemberRow | undefined;
  try {
    const res = await tx.query<{ user_id: string }>(
      'update core.memberships set role_keys = coalesce($2, role_keys), status = coalesce($3, status) where user_id = $1 returning user_id',
      [userId, patch.roleKeys ?? null, patch.status ?? null],
    );
    if (res.rows[0]) updated = (await tx.query<MemberRow>(`${MEMBER_SELECT} where m.user_id = $1`, [userId])).rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === 'LG001') return { ok: false, reason: 'last_owner' };
    throw e;
  }
  if (!updated) return { ok: false, reason: 'not_found' };
  await emit(tx, 'member.updated', { type: 'member', id: userId }, { userId, roleKeys: updated.role_keys, status: updated.status, version: updated.version });
  return { ok: true, member: toMember(updated) };
}

// Invitations -------------------------------------------------------------

export interface InvitationView {
  id: string;
  email: string;
  roleKeys: string[];
  status: 'pending' | 'accepted' | 'declined' | 'revoked';
  expired: boolean;
  expiresAt: string;
  createdAt: string;
}

type InvitationRow = { id: string; email: string; role_keys: string[]; status: InvitationView['status']; expired: boolean; expires_at: Date; created_at: Date };
const toInvitation = (r: InvitationRow): InvitationView => ({
  id: r.id, email: r.email, roleKeys: r.role_keys, status: r.status, expired: r.expired, expiresAt: r.expires_at.toISOString(), createdAt: r.created_at.toISOString(),
});
const INVITATION_COLUMNS = "id, email, role_keys, status, (status = 'pending' and expires_at <= now()) as expired, expires_at, created_at";

/** Pending invitations and the last 90 days of answered ones, newest first. */
export async function listInvitations(tx: Tx): Promise<InvitationView[]> {
  const { rows } = await tx.query<InvitationRow>(
    `select ${INVITATION_COLUMNS} from core.invitations where status = 'pending' or updated_at > now() - interval '90 days' order by created_at desc, id limit 200`,
  );
  return rows.map(toInvitation);
}

/** One invitation with who sent it, for the invitation email. Null when it is not in this organization. */
export async function invitationForMessage(tx: Tx, invitationId: string): Promise<(InvitationView & { invitedByName: string }) | null> {
  const { rows } = await tx.query<InvitationRow & { invited_by_name: string }>(
    `select i.id, i.email, i.role_keys, i.status, (i.status = 'pending' and i.expires_at <= now()) as expired, i.expires_at, i.created_at,
            u.display_name as invited_by_name
       from core.invitations i join core.users u on u.id = i.invited_by
      where i.id = $1`,
    [invitationId],
  );
  const r = rows[0];
  return r ? { ...toInvitation(r), invitedByName: r.invited_by_name } : null;
}

export type CreateInvitationResult =
  | { ok: true; invitation: InvitationView }
  | { ok: false; reason: 'beyond_your_roles' | 'already_member' | 'already_invited' | 'seat_limit' }
  | { ok: false; reason: 'unknown_role'; roles: string[] };

export async function createInvitation(tx: Tx, caller: Principal, input: { email: string; roleKeys: string[] }): Promise<CreateInvitationResult> {
  await lockFor(tx, 'members', 'all');
  const power = await withinCallerPower(tx, caller, input.roleKeys);
  if (!power.ok) return power;
  const member = await tx.query<{ status: string }>(
    "select m.status from core.memberships m join core.users u on u.id = m.user_id where lower(u.email) = $1 and m.status in ('active', 'suspended')",
    [input.email],
  );
  if (member.rows[0]) return { ok: false, reason: 'already_member' };
  // An expired invitation to the same address gives way to the new one; a live one stands.
  await tx.query("update core.invitations set status = 'revoked' where email = $1 and status = 'pending' and expires_at <= now()", [input.email]);
  const pending = await tx.query("select 1 from core.invitations where email = $1 and status = 'pending'", [input.email]);
  if (pending.rows[0]) return { ok: false, reason: 'already_invited' };
  if ((await seatsLeft(tx, caller)) <= 0) return { ok: false, reason: 'seat_limit' };
  try {
    const { rows } = await tx.query<InvitationRow>(
      `insert into core.invitations (org_id, email, role_keys, invited_by, expires_at)
       values ((select core.current_org_id()), $1, $2, $3, now() + make_interval(days => $4)) returning ${INVITATION_COLUMNS}`,
      [input.email, input.roleKeys, caller.userId, INVITATION_DAYS],
    );
    const invitation = toInvitation(rows[0] as InvitationRow);
    await emit(tx, 'member.invited', { type: 'invitation', id: invitation.id }, { invitationId: invitation.id, roleKeys: invitation.roleKeys });
    return { ok: true, invitation };
  } catch (e) {
    if ((e as { constraint?: string }).constraint === 'invitations_one_pending') return { ok: false, reason: 'already_invited' };
    throw e;
  }
}

export type RevokeInvitationResult =
  | { ok: true; invitation: InvitationView }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'beyond_your_roles' }
  | { ok: false; reason: 'not_pending'; status: string };

export async function revokeInvitation(tx: Tx, caller: Principal, invitationId: string): Promise<RevokeInvitationResult> {
  const { rows } = await tx.query<InvitationRow>(`select ${INVITATION_COLUMNS} from core.invitations where id = $1 for update`, [invitationId]);
  const inv = rows[0];
  if (!inv) return { ok: false, reason: 'not_found' };
  if (inv.status !== 'pending') return { ok: false, reason: 'not_pending', status: inv.status };
  if (!(await withinCallerPower(tx, caller, inv.role_keys)).ok) return { ok: false, reason: 'beyond_your_roles' };
  const updated = await tx.query<InvitationRow>(`update core.invitations set status = 'revoked' where id = $1 returning ${INVITATION_COLUMNS}`, [invitationId]);
  await emit(tx, 'invitation.revoked', { type: 'invitation', id: invitationId }, { invitationId });
  return { ok: true, invitation: toInvitation(updated.rows[0] as InvitationRow) };
}

// The invited person's side (user context, no organization) ------------------

export interface MyInvitationView {
  id: string;
  organization: { id: string; name: string };
  roleKeys: string[];
  expiresAt: string;
}

/** Pending invitations for the signed-in person's verified email. */
export async function myInvitations(tx: Tx, verifiedEmail: string): Promise<MyInvitationView[]> {
  const { rows } = await tx.query<{ id: string; org_id: string; org_name: string; role_keys: string[]; expires_at: Date }>('select * from core.my_invitations($1)', [verifiedEmail]);
  return rows.map((r) => ({ id: r.id, organization: { id: r.org_id, name: r.org_name }, roleKeys: r.role_keys, expiresAt: r.expires_at.toISOString() }));
}

/**
 * Accepts or declines an invitation addressed to the signed-in person's verified email. Returns the
 * organization's id, or null when there is no such invitation for them (missing, expired, answered,
 * another address): all look the same, so nothing leaks about other people's invitations.
 */
export async function answerInvitation(tx: Tx, invitationId: string, verifiedEmail: string, accept: boolean): Promise<string | null> {
  const { rows } = await tx.query<{ org_id: string | null }>('select core.answer_invitation($1, $2, $3) as org_id', [invitationId, verifiedEmail, accept]);
  return rows[0]?.org_id ?? null;
}

