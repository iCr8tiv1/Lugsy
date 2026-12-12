import type { z } from 'zod';
import type { CreateTireOfferRequest, ListTireOffersQuery, TireOffer, UpdateTireOfferRequest } from '@lugsy/contracts';
import { emit, organizationProfile, type Tx } from '@lugsy/core';
import { tireProductExists } from './rule-sets';

/*
 * The tires an organization sells on its booking page. Prices are data the organization edits (rule 5);
 * every quote copies the price it used, so editing an offer never changes a quote or job.
 */

type Row = {
  id: string; brand: string; model: string; size: string; season: TireOffer['season']; unit_price_cents: string;
  currency: string; active: boolean; tire_product_id: string | null; updated_at: Date; version: number;
};
const COLUMNS = 'id, brand, model, size, season, unit_price_cents, currency, active, tire_product_id, updated_at, version';
const toOffer = (r: Row): TireOffer => ({
  id: r.id,
  brand: r.brand,
  model: r.model,
  size: r.size,
  season: r.season,
  unitPriceCents: Number(r.unit_price_cents),
  currency: r.currency,
  active: r.active,
  productId: r.tire_product_id,
  updatedAt: r.updated_at.toISOString(),
  version: r.version,
});

/** Sizes compare without the P (passenger) prefix and the Z speed marker: P225/60R17 sells as 225/60R17. */
export const normalizeSize = (size: string) => size.toUpperCase().replace(/^P(?=\d)/, '').replace(/ZR/, 'R');

export async function listTireOffers(tx: Tx, query: z.output<typeof ListTireOffersQuery>): Promise<TireOffer[]> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (query.size) {
    values.push(normalizeSize(query.size));
    where.push(`size = $${values.length}`);
  }
  if (query.active !== undefined) {
    values.push(query.active);
    where.push(`active = $${values.length}`);
  }
  const { rows } = await tx.query<Row>(
    `select ${COLUMNS} from catalog.tire_offers ${where.length ? `where ${where.join(' and ')}` : ''} order by size, unit_price_cents, brand, model, id limit 500`,
    values,
  );
  return rows.map(toOffer);
}

export async function getTireOffer(tx: Tx, offerId: string): Promise<TireOffer | null> {
  const { rows } = await tx.query<Row>(`select ${COLUMNS} from catalog.tire_offers where id = $1`, [offerId]);
  return rows[0] ? toOffer(rows[0]) : null;
}

export type CreateOfferResult = { ok: true; offer: TireOffer } | { ok: false; reason: 'tire_not_found' };

export async function createTireOffer(tx: Tx, input: z.output<typeof CreateTireOfferRequest>): Promise<CreateOfferResult> {
  if (input.productId && !(await tireProductExists(tx, input.productId))) return { ok: false, reason: 'tire_not_found' };
  const org = await organizationProfile(tx);
  if (!org) throw new Error('no organization in context');
  const { rows } = await tx.query<Row>(
    `insert into catalog.tire_offers (org_id, brand, model, size, season, unit_price_cents, currency, tire_product_id)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7) returning ${COLUMNS}`,
    [input.brand, input.model, normalizeSize(input.size), input.season, input.unitPriceCents, org.currency, input.productId ?? null],
  );
  const offer = toOffer(rows[0] as Row);
  await emit(tx, 'tire.offer_created', { type: 'tire_offer', id: offer.id }, { offerId: offer.id, unitPriceCents: offer.unitPriceCents, active: offer.active });
  return { ok: true, offer };
}

export type UpdateOfferResult =
  | { ok: true; offer: TireOffer }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

export async function updateTireOffer(tx: Tx, offerId: string, patch: z.output<typeof UpdateTireOfferRequest>): Promise<UpdateOfferResult> {
  const { rows } = await tx.query<Row>(
    `update catalog.tire_offers set
       brand = coalesce($3, brand), model = coalesce($4, model), season = coalesce($5, season),
       unit_price_cents = coalesce($6, unit_price_cents), active = coalesce($7, active)
     where id = $1 and version = $2 returning ${COLUMNS}`,
    [offerId, patch.version, patch.brand ?? null, patch.model ?? null, patch.season ?? null, patch.unitPriceCents ?? null, patch.active ?? null],
  );
  if (!rows[0]) {
    const current = await tx.query<{ version: number }>('select version from catalog.tire_offers where id = $1', [offerId]);
    return current.rows[0] ? { ok: false, reason: 'version_conflict', currentVersion: current.rows[0].version } : { ok: false, reason: 'not_found' };
  }
  const offer = toOffer(rows[0]);
  await emit(tx, 'tire.offer_updated', { type: 'tire_offer', id: offer.id }, { offerId: offer.id, unitPriceCents: offer.unitPriceCents, active: offer.active });
  return { ok: true, offer };
}
