import type { Tx } from './tenancy';

export interface OrganizationProfile {
  id: string;
  name: string;
  currency: string;
  timeZone: string;
  status: 'active' | 'suspended' | 'closed';
}

/** The current organization's name, currency and time zone, as row-level security allows it to see itself. */
export async function organizationProfile(tx: Tx): Promise<OrganizationProfile | null> {
  const { rows } = await tx.query<{ id: string; name: string; currency: string; time_zone: string; status: OrganizationProfile['status'] }>(
    'select id, name, currency, time_zone, status from core.organizations where id = (select core.current_org_id())',
  );
  const r = rows[0];
  return r ? { id: r.id, name: r.name, currency: r.currency, timeZone: r.time_zone, status: r.status } : null;
}

/** Feature flags switched on for the current organization (ADR 0029). Works in system transactions too. */
export async function currentOrgFlags(tx: Tx): Promise<ReadonlySet<string>> {
  const { rows } = await tx.query<{ flags: string[] | null }>('select core.flags_for_org(core.current_org_id()) as flags');
  return new Set(rows[0]?.flags ?? []);
}

/** Organizations with a flag on, for workers' per-organization sweeps (system transactions only). */
export async function orgsWithFlag(tx: Tx, key: string, limit = 500): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>('select core.orgs_with_flag($1, $2) as id', [key, limit]);
  return rows.map((r) => r.id);
}
