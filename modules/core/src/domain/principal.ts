import type { EndpointPermission, Feature, Flag, Permission } from '@lugsy/contracts';
import { entitled, type Plan } from './entitlements';

/** Who is acting, for which organization, with what they are allowed to do. Loaded once per request. */
export interface Principal {
  userId: string;
  orgId: string;
  orgKind: string;
  /** Null when the membership covers the whole organization. */
  unitId: string | null;
  roleKeys: readonly string[];
  permissions: ReadonlySet<string>;
  plan: Plan;
  /** Feature flags on for the organization (ADR 0029). */
  flags: ReadonlySet<string>;
}

export type AccessDenial =
  | { code: 'auth.not_member'; status: 403; detail: string }
  | { code: 'org.inactive'; status: 403; detail: string }
  | { code: 'auth.permission_denied'; status: 403; detail: string }
  | { code: 'plan.feature_unavailable'; status: 403; detail: string }
  | { code: 'flag.off'; status: 403; detail: string };

/** Pure decision: may this principal call an endpoint needing this permission, plan feature and flag? */
export function authorize(principal: Principal, permission: EndpointPermission, feature: Feature | null, flag?: Flag | null): AccessDenial | null {
  if (permission !== 'public' && permission !== 'authenticated' && permission !== 'member' && !principal.permissions.has(permission satisfies Permission)) {
    return { code: 'auth.permission_denied', status: 403, detail: `Requires the ${permission} permission.` };
  }
  if (feature !== null && !entitled(principal.plan, feature)) {
    return { code: 'plan.feature_unavailable', status: 403, detail: `The ${principal.plan.key} plan does not include ${feature}.` };
  }
  if (flag && !principal.flags.has(flag)) {
    return { code: 'flag.off', status: 403, detail: `${flag} is not switched on for this organization yet.` };
  }
  return null;
}

/** Combines role permissions. An organization's own role replaces the standard role with the same key. */
export function permissionsFor(
  roleKeys: readonly string[],
  roles: ReadonlyArray<{ orgId: string | null; key: string; permissions: readonly string[] }>,
): Set<string> {
  const out = new Set<string>();
  for (const key of roleKeys) {
    const own = roles.find((r) => r.key === key && r.orgId !== null);
    const role = own ?? roles.find((r) => r.key === key && r.orgId === null);
    for (const p of role?.permissions ?? []) out.add(p);
  }
  return out;
}
