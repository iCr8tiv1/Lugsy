/** Everyone is an organization: a solo tech is an organization of one. */
export const ORGANIZATION_KINDS = ['platform', 'solo_operator', 'fleet_operator', 'partner_company', 'enterprise'] as const;
export type OrganizationKind = (typeof ORGANIZATION_KINDS)[number];
