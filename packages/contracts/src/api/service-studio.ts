import { z } from 'zod';
import { defineEndpoint } from './endpoint';

const cents = z.number().int().min(0);

/** A pricing rule set as Service Studio edits it. Published versions are frozen in catalog.rule_versions. */
export const RuleSet = z.object({
  currency: z.string().length(3),
  installCentsPerTire: cents,
  valveCentsPerTire: cents,
  disposalCentsPerTire: cents,
  mobileFeeCents: cents,
  /** Tax on tires and parts in basis points: 700 = 7%. */
  taxBasisPoints: z.number().int().min(0).max(5000),
});
export type RuleSet = z.infer<typeof RuleSet>;

export const SampleJob = z.object({
  label: z.string().min(1).max(80),
  tirePriceCents: cents,
  tireCount: z.number().int().min(1).max(6),
});

export const QuoteLine = z.object({
  kind: z.enum(['tire', 'service', 'fee', 'tax']),
  code: z.string(),
  quantity: z.number(),
  unitCents: z.number().int(),
  totalCents: z.number().int(),
});

export const PricedSample = z.object({
  label: z.string(),
  lines: z.array(QuoteLine),
  subtotalCents: z.number().int(),
  taxCents: z.number().int(),
  totalCents: z.number().int(),
});

export const PreviewRuleSetRequest = z.object({
  ruleSet: RuleSet,
  samples: z.array(SampleJob).min(1).max(50),
});

export const PreviewRuleSetResponse = z.object({
  engineVersion: z.string(),
  currency: z.string().length(3),
  results: z.array(PricedSample),
});

export const previewRuleSet = defineEndpoint({
  operationId: 'previewRuleSet',
  method: 'POST',
  path: '/v1/service-studio/rule-sets/preview',
  summary: 'Price sample jobs against a draft rule set before it is published',
  tags: ['service-studio'],
  permission: 'pricing.preview',
  feature: 'service_studio',
  sideEffects: false,
  request: { body: PreviewRuleSetRequest },
  response: { status: 200, body: PreviewRuleSetResponse },
});
