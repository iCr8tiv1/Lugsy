import { z } from 'zod';
import { CurrencyCode } from '../money';
import { defineEndpoint } from './endpoint';

const cents = z.number().int().min(0);

// Job checklist -----------------------------------------------------------

/** Kinds of photo a checklist step can ask for (job media kinds other than the signature). */
import { CHECKLIST_PHOTO_KINDS, MEASURE_UNITS, STANDARD_CHECKLIST as STANDARD_STEPS } from '../light';
export { CHECKLIST_PHOTO_KINDS, MEASURE_UNITS };

const stepBase = {
  /** Stable key the app and the API use for the step, e.g. torque_lugs. */
  key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/, 'Use lowercase letters, digits and underscores'),
  label: z.string().trim().min(1).max(80),
  /** A job cannot be marked installed until every required step is recorded. */
  required: z.boolean().default(true),
};

/** One thing the technician records on site. */
export const ChecklistStep = z.discriminatedUnion('kind', [
  /** A yes: the technician confirms it was done. */
  z.object({ ...stepBase, kind: z.literal('confirm') }),
  /** A number within a range, e.g. lug torque or tire pressure. */
  z.object({ ...stepBase, kind: z.literal('measure'), unit: z.enum(MEASURE_UNITS), min: z.number(), max: z.number() }),
  /** A photo of the given kind, taken on this job. */
  z.object({ ...stepBase, kind: z.literal('photo'), photoKind: z.enum(CHECKLIST_PHOTO_KINDS) }),
  /** The customer's signature, captured on the phone. */
  z.object({ ...stepBase, kind: z.literal('signature') }),
]);
export type ChecklistStep = z.infer<typeof ChecklistStep>;

export const Checklist = z
  .object({ steps: z.array(ChecklistStep).max(20) })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.steps.forEach((s, i) => {
      if (seen.has(s.key)) ctx.addIssue({ code: 'custom', path: ['steps', i, 'key'], message: `Step key ${s.key} is used twice` });
      seen.add(s.key);
      if (s.kind === 'measure' && !(s.min < s.max)) ctx.addIssue({ code: 'custom', path: ['steps', i, 'max'], message: 'max must be greater than min' });
    });
  });
export type Checklist = z.infer<typeof Checklist>;

/** What a new price list gets unless it says otherwise (defined schema-free for browsers, ADR 0032). */
export const STANDARD_CHECKLIST: Checklist = { steps: STANDARD_STEPS.steps.map((s) => ({ ...s })) };

/**
 * How the vehicle catalog is priced (ADR 0035): each product's list price moved by a markup, then rounded.
 * A price list without this section sells only the company's own tire offers.
 */
export const CatalogPricing = z.object({
  /** Markup on the catalog's list price for tires, in basis points: 1000 = +10%, -500 = 5% off. */
  tireMarkupBp: z.number().int().min(-9000).max(50000),
  /** The same for wheels. */
  wheelMarkupBp: z.number().int().min(-9000).max(50000),
  /** cent: as calculated; dollar: whole dollars; ninety_nine: up to the next .99. */
  rounding: z.enum(['cent', 'dollar', 'ninety_nine']).default('ninety_nine'),
  /** Fitting a new wheel to the hub (hub rings, lug check, torque), per wheel. */
  wheelInstallCentsPerWheel: cents,
  /** Brands shown first and marked as recommended. */
  featuredBrands: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
});
export type CatalogPricing = z.infer<typeof CatalogPricing>;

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
  /**
   * What the technician records on site before a job counts as installed. Frozen with the version, so
   * a job always completes against the checklist it was booked under. A version without one (saved
   * before checklists existed) asks for nothing; an empty list asks for nothing on purpose.
   */
  checklist: Checklist.optional(),
  /** Catalog pricing; absent on versions saved before the catalog, and on lists that sell only their own offers. */
  catalog: CatalogPricing.optional(),
});
export type RuleSet = z.infer<typeof RuleSet>;

/** A rule set as clients save it: leaving out the checklist means the standard one. */
export const RuleSetInput = RuleSet.extend({ checklist: Checklist.default(STANDARD_CHECKLIST) });

export const SampleJob = z.object({
  label: z.string().min(1).max(80),
  tirePriceCents: cents,
  tireCount: z.number().int().min(1).max(6),
});

export const QuoteLine = z.object({
  kind: z.enum(['tire', 'wheel', 'service', 'fee', 'tax']),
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

export const SaveDraftRequest = z.object({ rules: RuleSetInput });
export const UpdateDraftRequest = z.object({ version: z.number().int().positive(), rules: RuleSetInput });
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
