import type { EndpointOutput, Endpoints, RuleSet } from '@lugsy/contracts';
import { ENGINE_VERSION, priceJob, type RuleSet as EngineRuleSet } from '@lugsy/quote-engine';

type Sample = { label: string; tirePriceCents: number; tireCount: number };

/** Prices sample jobs against a draft rule set. No database: nothing is saved. */
export function previewRuleSet(ruleSet: RuleSet, samples: Sample[]): EndpointOutput<Endpoints['previewRuleSet']> {
  const engineRules: EngineRuleSet = { ruleVersionId: 'draft', ...ruleSet };
  return {
    engineVersion: ENGINE_VERSION,
    currency: ruleSet.currency,
    results: samples.map((s) => {
      const q = priceJob({ tirePriceCents: s.tirePriceCents, tireCount: s.tireCount }, engineRules);
      return { label: s.label, lines: q.lines, subtotalCents: q.subtotalCents, taxCents: q.taxCents, totalCents: q.totalCents };
    }),
  };
}
