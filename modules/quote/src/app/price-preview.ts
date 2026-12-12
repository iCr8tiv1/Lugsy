import { getPublishedRuleSet } from '@lugsy/catalog';
import type { Tx } from '@lugsy/core';
import { priceJob } from '@lugsy/quote-engine';
import { describeLine } from '../domain/describe';

export type PricePreview =
  | {
      ok: true;
      ruleSetId: string;
      currency: string;
      lines: Array<{ kind: 'tire' | 'service' | 'fee' | 'discount' | 'tax'; code: string; description: string; quantity: number; unitCents: number; totalCents: number }>;
      subtotalCents: number;
      taxCents: number;
      totalCents: number;
    }
  | { ok: false; reason: 'no_published_price_list' };

/**
 * What a job would cost with the published price list, without saving a quote. The same engine and
 * rules as createQuote, so a quote made right after prices to the same cent.
 */
export async function previewPrice(tx: Tx, input: { tirePriceCents: number; tireCount: number; tireDescription: string }): Promise<PricePreview> {
  const published = await getPublishedRuleSet(tx);
  if (!published) return { ok: false, reason: 'no_published_price_list' };
  const priced = priceJob({ tirePriceCents: input.tirePriceCents, tireCount: input.tireCount }, { ruleVersionId: published.id, ...published.rules });
  return {
    ok: true,
    ruleSetId: published.id,
    currency: priced.currency,
    lines: priced.lines.map((l) => ({ kind: l.kind, code: l.code, description: describeLine(l, input.tireDescription), quantity: l.quantity, unitCents: l.unitCents, totalCents: l.totalCents })),
    subtotalCents: priced.subtotalCents,
    taxCents: priced.taxCents,
    totalCents: priced.totalCents,
  };
}
