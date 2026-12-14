import { getPublishedRuleSet } from '@lugsy/catalog';
import type { Tx } from '@lugsy/core';
import { priceJob } from '@lugsy/quote-engine';
import { describeLine } from '../domain/describe';

export type PricePreview =
  | {
      ok: true;
      ruleSetId: string;
      currency: string;
      lines: Array<{ kind: 'tire' | 'wheel' | 'service' | 'fee' | 'discount' | 'tax'; code: string; description: string; quantity: number; unitCents: number; totalCents: number }>;
      subtotalCents: number;
      taxCents: number;
      totalCents: number;
    }
  | { ok: false; reason: 'no_published_price_list' };

export interface PriceInput {
  tirePriceCents: number;
  tireCount: number;
  tireDescription: string;
  wheel?: { unitCents: number; count: number; description: string } | undefined;
}

/**
 * What a job would cost with the published price list, without saving a quote. The same engine and
 * rules as createQuote, so a quote made right after prices to the same cent. With `wheel`, it prices new
 * wheels (with `tireCount` new tires as a package, or 0 to move the customer's tires over); that needs
 * catalog prices in the published list.
 */
export async function previewPrice(tx: Tx, input: PriceInput): Promise<PricePreview> {
  const price = await previewPricer(tx);
  return price(input);
}

/**
 * Loads the published price list once and returns a pricer for many jobs, for a page that shows a
 * price on every option. Null when nothing is published.
 */
export async function previewPricer(tx: Tx): Promise<(input: PriceInput) => PricePreview> {
  const published = await getPublishedRuleSet(tx);
  return (input) => {
    if (!published) return { ok: false, reason: 'no_published_price_list' };
    if (input.wheel && !published.rules.catalog) return { ok: false, reason: 'no_published_price_list' };
    const priced = priceJob(
      { tirePriceCents: input.tirePriceCents, tireCount: input.tireCount, ...(input.wheel ? { wheel: { unitCents: input.wheel.unitCents, count: input.wheel.count } } : {}) },
      { ruleVersionId: published.id, ...published.rules, wheelInstallCentsPerWheel: published.rules.catalog?.wheelInstallCentsPerWheel },
    );
    return {
      ok: true,
      ruleSetId: published.id,
      currency: priced.currency,
      lines: priced.lines.map((l) => ({
        kind: l.kind,
        code: l.code,
        description: describeLine(l, input.tireDescription, input.wheel?.description),
        quantity: l.quantity,
        unitCents: l.unitCents,
        totalCents: l.totalCents,
      })),
      subtotalCents: priced.subtotalCents,
      taxCents: priced.taxCents,
      totalCents: priced.totalCents,
    };
  };
}
