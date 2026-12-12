import { z } from 'zod';
import { CurrencyCode } from '../money';
import { defineEndpoint } from './endpoint';

const cents = z.number().int().min(0);

/** A pricing rule set as Service Studio edits it. Published versions are frozen in catalog.rule_versions. */
export const RuleSet = z.object({
  currency: CurrencyCode,
  installCentsPerTire: cents,
  valveCentsPerTire: cents,
  disposalCentsPerTire: cents,
  mobileFeeCents: cents,
  /** Tax on tires and parts in basis points: 700 = 7%. */
  taxBasisPoints: z.number().int().min(0).max(5000),
  /** How long a quote priced with these rules stays valid. */
  quoteValidDays: z.number().int().min(1).max(90).default(14),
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
  currency: CurrencyCode,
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

// Price lists (rule set versions) -------------------------------------------

/** One version of an organization's price list. Drafts can change; a published version never does. */
export const RuleSetVersion = z.object({
  id: z.uuid(),
  number: z.number().int().positive(),
  status: z.enum(['draft', 'published', 'retired']),
  rules: RuleSet,
  publishedAt: z.iso.datetime().nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
});
export type RuleSetVersion = z.infer<typeof RuleSetVersion>;

export const RuleSetVersionList = z.object({
  /** The version quotes are priced with now, if any. */
  publishedId: z.uuid().nullable(),
  items: z.array(RuleSetVersion),
});

export const SaveDraftRequest = z.object({ rules: RuleSet });
export const UpdateDraftRequest = z.object({ version: z.number().int().positive(), rules: RuleSet });
export const PublishRequest = z.object({ version: z.number().int().positive() });
const RuleSetParams = z.object({ ruleSetId: z.uuid() });

export const listRuleSets = defineEndpoint({
  operationId: 'listRuleSets',
  method: 'GET',
  path: '/v1/service-studio/rule-sets',
  summary: 'Every version of the price list, newest first, and which one is published',
  tags: ['service-studio'],
  permission: 'pricing.preview',
  feature: 'service_studio',
  sideEffects: false,
  request: {},
  response: { status: 200, body: RuleSetVersionList },
});

export const createDraftRuleSet = defineEndpoint({
  operationId: 'createDraftRuleSet',
  method: 'POST',
  path: '/v1/service-studio/rule-sets',
  summary: 'Save a new draft version of the price list',
  tags: ['service-studio'],
  permission: 'pricing.publish',
  feature: 'service_studio',
  sideEffects: true,
  request: { body: SaveDraftRequest },
  response: { status: 201, body: RuleSetVersion },
});

export const updateDraftRuleSet = defineEndpoint({
  operationId: 'updateDraftRuleSet',
  method: 'PATCH',
  path: '/v1/service-studio/rule-sets/{ruleSetId}',
  summary: 'Change a draft. Published and retired versions cannot change; save a new draft instead.',
  tags: ['service-studio'],
  permission: 'pricing.publish',
  feature: 'service_studio',
  sideEffects: true,
  request: { params: RuleSetParams, body: UpdateDraftRequest },
  response: { status: 200, body: RuleSetVersion },
});

export const publishRuleSet = defineEndpoint({
  operationId: 'publishRuleSet',
  method: 'POST',
  path: '/v1/service-studio/rule-sets/{ruleSetId}/publish',
  summary: 'Publish a draft. New quotes use it; the previous version is retired; existing quotes keep their prices.',
  tags: ['service-studio'],
  permission: 'pricing.publish',
  feature: 'service_studio',
  sideEffects: true,
  request: { params: RuleSetParams, body: PublishRequest },
  response: { status: 200, body: RuleSetVersion },
});
