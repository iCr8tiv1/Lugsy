import type { Tx } from './tenancy';

/**
 * Whether a point is inside the organization's service area: inside any active zone, or anywhere when
 * the organization has drawn no zones yet.
 */
export async function inServiceArea(tx: Tx, point: { lat: number; lng: number }): Promise<boolean> {
  const { rows } = await tx.query<{ inside: boolean }>(
    `select not exists (select 1 from core.zones where is_active)
            or exists (select 1 from core.zones where is_active
                        and extensions.st_covers(area, extensions.st_setsrid(extensions.st_makepoint($2, $1), 4326)::extensions.geography)) as inside`,
    [point.lat, point.lng],
  );
  return rows[0]?.inside === true;
}
