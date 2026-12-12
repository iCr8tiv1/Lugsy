import type { z } from 'zod';
import type { CreateQuoteRequest, ListQuotesQuery, Quote } from '@lugsy/contracts';
import { getCustomer } from '@lugsy/booking';
import { getPublishedRuleSet, ruleSetNumbers, tireProductExists } from '@lugsy/catalog';
import { emit, type Tx } from '@lugsy/core';
import { priceJob } from '@lugsy/quote-engine';
import { describeLine } from '../domain/describe';

/*
 * Quotes: a customer, optionally one of their vehicles, and a tire choice, priced by the quote engine
 * against the organization's published price list. The quote stores the price list version and
 * engine version, so it always shows what priced it, and publishing new prices never changes it.
 */

type QuoteRow = {
  id: string; customer_id: string; vehicle_id: string | null; rule_version_id: string; status: Quote['status'];
  subtotal_cents: string; tax_cents: string; total_cents: string; currency: string; expires_at: Date;
  engine_version: string; version: number; created_at: Date;
};
type LineRow = {
  quote_id: string; kind: Quote['lines'][number]['kind']; service_code: string | null; description: string;
  quantity: string; unit_cents: string; total_cents: string; tire_product_id: string | null;
};

// An open quote past its expiry reads as expired; no job has to flip it.
const QUOTE_COLUMNS = `id, customer_id, vehicle_id, rule_version_id,
  case when status = 'open' and expires_at <= now() then 'expired' else status end as status,
  subtotal_cents, tax_cents, total_cents, currency, expires_at, engine_version, version, created_at`;

async function hydrate(tx: Tx, rows: QuoteRow[]): Promise<Quote[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [lines, numbers] = [
    await tx.query<LineRow>(
      `select quote_id, kind, service_code, description, quantity, unit_cents, total_cents, tire_product_id
         from quote.quote_lines where quote_id = any($1::uuid[]) order by quote_id, position`,
      [ids],
    ),
    await ruleSetNumbers(tx, [...new Set(rows.map((r) => r.rule_version_id))]),
  ];
  return rows.map((r) => ({
    id: r.id,
    customerId: r.customer_id,
    vehicleId: r.vehicle_id,
    status: r.status,
    currency: r.currency,
    lines: lines.rows
      .filter((l) => l.quote_id === r.id)
      .map((l) => ({
        kind: l.kind,
        code: l.service_code ?? l.kind,
        description: l.description,
        quantity: Number(l.quantity),
        unitCents: Number(l.unit_cents),
        totalCents: Number(l.total_cents),
        tireProductId: l.tire_product_id,
      })),
    subtotalCents: Number(r.subtotal_cents),
    taxCents: Number(r.tax_cents),
    totalCents: Number(r.total_cents),
    expiresAt: r.expires_at.toISOString(),
    pricedWith: { ruleSetId: r.rule_version_id, ruleSetNumber: numbers.get(r.rule_version_id) ?? 0, engineVersion: r.engine_version },
    version: r.version,
    createdAt: r.created_at.toISOString(),
  }));
}

export type CreateQuoteResult =
  | { ok: true; quote: Quote }
  | { ok: false; reason: 'customer_not_found' | 'vehicle_not_found' | 'tire_not_found' | 'no_published_price_list' };

export async function createQuote(tx: Tx, input: z.output<typeof CreateQuoteRequest>): Promise<CreateQuoteResult> {
  const customer = await getCustomer(tx, input.customerId);
  if (!customer || customer.erasedAt !== null) return { ok: false, reason: 'customer_not_found' };
  if (input.vehicleId && !customer.vehicles.some((v) => v.id === input.vehicleId)) return { ok: false, reason: 'vehicle_not_found' };
  if (input.tire.productId && !(await tireProductExists(tx, input.tire.productId))) return { ok: false, reason: 'tire_not_found' };
  const published = await getPublishedRuleSet(tx);
  if (!published) return { ok: false, reason: 'no_published_price_list' };

  const priced = priceJob({ tirePriceCents: input.tire.unitPriceCents, tireCount: input.tireCount }, { ruleVersionId: published.id, ...published.rules });

  const inserted = await tx.query<{ id: string }>(
    `insert into quote.quotes (org_id, customer_id, vehicle_id, rule_version_id, subtotal_cents, tax_cents, total_cents, currency, expires_at, engine_version)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8), $9)
     returning id`,
    [input.customerId, input.vehicleId ?? null, published.id, priced.subtotalCents, priced.taxCents, priced.totalCents, priced.currency, published.rules.quoteValidDays, priced.engineVersion],
  );
  const quoteId = inserted.rows[0]?.id;
  if (!quoteId) throw new Error('quote insert returned no id');

  for (const [position, line] of priced.lines.entries()) {
    await tx.query(
      `insert into quote.quote_lines (org_id, quote_id, position, kind, tire_product_id, service_code, description, quantity, unit_cents, total_cents)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        quoteId,
        position,
        line.kind,
        line.code === 'tire' ? (input.tire.productId ?? null) : null,
        line.code,
        describeLine(line, input.tire.description),
        line.quantity,
        line.unitCents,
        line.totalCents,
      ],
    );
  }
  await emit(tx, 'quote.created', { type: 'quote', id: quoteId }, {
    quoteId,
    customerId: input.customerId,
    vehicleId: input.vehicleId ?? null,
    ruleSetId: published.id,
    engineVersion: priced.engineVersion,
    currency: priced.currency,
    totalCents: priced.totalCents,
    tireCount: input.tireCount,
  });
  const quote = await getQuote(tx, quoteId);
  if (!quote) throw new Error('quote vanished after insert');
  return { ok: true, quote };
}

export async function getQuote(tx: Tx, quoteId: string): Promise<Quote | null> {
  const { rows } = await tx.query<QuoteRow>(`select ${QUOTE_COLUMNS} from quote.quotes where id = $1`, [quoteId]);
  return (await hydrate(tx, rows))[0] ?? null;
}

export async function listQuotes(tx: Tx, query: z.output<typeof ListQuotesQuery>): Promise<{ items: Quote[]; nextCursor: string | null }> {
  const { rows } = await tx.query<QuoteRow>(
    `select ${QUOTE_COLUMNS} from quote.quotes
      where customer_id = $1 and ($2::uuid is null or id < $2::uuid)
      order by id desc limit $3`,
    [query.customerId, query.cursor ?? null, query.limit + 1],
  );
  const page = await hydrate(tx, rows.slice(0, query.limit));
  return { items: page, nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null };
}

export type DecisionResult =
  | { ok: true; quote: Quote }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_open'; status: Quote['status'] }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

/** Accepts or voids an open quote. An expired quote can be neither: price it again. */
export async function decideQuote(tx: Tx, quoteId: string, expectedVersion: number, decision: 'accepted' | 'void'): Promise<DecisionResult> {
  const { rows } = await tx.query<{ id: string; customer_id: string; version: number }>(
    `update quote.quotes set status = $3
      where id = $1 and version = $2 and status = 'open' and expires_at > now()
      returning id, customer_id, version`,
    [quoteId, expectedVersion, decision],
  );
  const row = rows[0];
  if (!row) {
    const current = await getQuote(tx, quoteId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.status !== 'open') return { ok: false, reason: 'not_open', status: current.status };
    return { ok: false, reason: 'version_conflict', currentVersion: current.version };
  }
  await emit(tx, decision === 'accepted' ? 'quote.accepted' : 'quote.voided', { type: 'quote', id: row.id }, {
    quoteId: row.id,
    customerId: row.customer_id,
    version: row.version,
  });
  const quote = await getQuote(tx, quoteId);
  if (!quote) throw new Error('quote vanished after update');
  return { ok: true, quote };
}
