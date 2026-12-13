import { z } from 'zod';
import { defineEndpoint } from './endpoint';

/*
 * Intelligence (ADR 0029). v0 suggestions come from rules, not a model vendor: jobs at risk of running
 * late, and tires to reorder. A person accepts or rejects each; nothing is applied automatically.
 * Accepting records the decision; the office then acts (reassigns, calls, orders) as usual.
 */

const id = z.uuid();
const timestamp = z.iso.datetime();

export const SuggestionKind = z.enum(['late_risk', 'reorder']);
export const SuggestionStatus = z.enum(['proposed', 'accepted', 'rejected', 'expired']);

export const LateRiskDetail = z.object({
  kind: z.literal('late_risk'),
  jobId: id,
  technicianUserId: id,
  projectedArrival: timestamp,
  windowEnd: timestamp,
  minutesLate: z.number().int().positive(),
  /** live: from the van's position; projected: the plan pushed back by how far behind the day is. */
  basis: z.enum(['live', 'projected']),
});

export const ReorderDetail = z.object({
  kind: z.literal('reorder'),
  productId: id,
  description: z.string(),
  freeOnHand: z.number().int(),
  onOrder: z.number().int().min(0),
  usedFromStock: z.number().int().min(0),
  perWeek: z.number().min(0),
  daysOfCover: z.number().min(0),
  quantity: z.number().int().positive(),
});

export const Suggestion = z.object({
  id,
  kind: SuggestionKind,
  status: SuggestionStatus,
  detail: z.discriminatedUnion('kind', [LateRiskDetail, ReorderDetail]),
  /** What produced it: 'rules' with its version for v0. */
  model: z.string(),
  modelVersion: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  decidedAt: timestamp.nullable(),
  decidedBy: id.nullable(),
  reason: z.string().nullable(),
  version: z.number().int().positive(),
});
export type Suggestion = z.infer<typeof Suggestion>;

export const SuggestionList = z.object({ items: z.array(Suggestion) });

export const DecideSuggestionRequest = z.object({
  decision: z.enum(['accept', 'reject']),
  version: z.number().int().positive(),
  /** Why, in a few words. Helps tune the rules; optional. */
  reason: z.string().trim().min(1).max(300).optional(),
});

export const RefreshedSuggestions = z.object({
  created: z.number().int().min(0),
  updated: z.number().int().min(0),
  expired: z.number().int().min(0),
});

export const listSuggestions = defineEndpoint({
  operationId: 'listSuggestions',
  method: 'GET',
  path: '/v1/intel/suggestions',
  summary: 'Suggestions for the office: open ones by default, most urgent first',
  tags: ['intel'],
  permission: 'intel.read',
  feature: null,
  flag: 'intel_suggestions',
  sideEffects: false,
  request: { query: z.object({ status: SuggestionStatus.default('proposed'), limit: z.coerce.number().int().min(1).max(100).default(50) }) },
  response: { status: 200, body: SuggestionList },
});

export const decideSuggestion = defineEndpoint({
  operationId: 'decideSuggestion',
  method: 'POST',
  path: '/v1/intel/suggestions/{suggestionId}/decision',
  summary: 'Accept or reject a suggestion',
  tags: ['intel'],
  permission: 'intel.read',
  feature: null,
  flag: 'intel_suggestions',
  sideEffects: true,
  request: { params: z.object({ suggestionId: id }), body: DecideSuggestionRequest },
  response: { status: 200, body: Suggestion },
});

export const refreshSuggestions = defineEndpoint({
  operationId: 'refreshSuggestions',
  method: 'POST',
  path: '/v1/intel/suggestions/refresh',
  summary: 'Run the rules now (the workers also run them every few minutes)',
  tags: ['intel'],
  permission: 'intel.read',
  feature: null,
  flag: 'intel_suggestions',
  sideEffects: true,
  request: {},
  response: { status: 200, body: RefreshedSuggestions },
});
