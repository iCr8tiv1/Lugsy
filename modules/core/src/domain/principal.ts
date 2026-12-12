import type { EndpointPermission, Feature, Permission } from '@lugsy/contracts';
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
}

export type AccessDenial =
  | { code: 'auth.not_member'; status: 403; detail: string }
  | { code: 'org.inactive'; status: 403; detail: string }
  | { code: 'auth.permission_denied'; status: 403; detail: string }
  | { code: 'plan.feature_unavailable'; status: 403; detail: string };

/** Pure decision: may this principal call an endpoint needing this permission and feature? */
export function authorize(principal: Principal, permission: EndpointPermission, feature: Feature | null): AccessDenial | null {
  if (permission !== 'public' && permission !== 'authenticated' && !principal.permissions.has(permission satisfies Permission)) {
    return { code: 'auth.permission_denied', status: 403, detail: `Requires the ${permission} permission.` };
  }
  if (feature !== null && !entitled(principal.plan, feature)) {
    return { code: 'plan.feature_unavailable', status: 403, detail: `The ${principal.plan.key} plan does not include ${feature}.` };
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
