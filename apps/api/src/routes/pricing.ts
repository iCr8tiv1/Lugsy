import { endpoints } from '@lugsy/contracts';
import { createDraftRuleSet, listRuleSets, publishRuleSet, updateDraftRuleSet, type DraftResult } from '@lugsy/catalog';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

function unwrap(r: DraftResult) {
  if (r.ok) return r.value;
  if (r.reason === 'not_found') throw new ApiError(404, 'pricing.not_found', 'Price list version not found');
  if (r.reason === 'not_draft') {
    throw new ApiError(409, 'pricing.not_draft', `This version is ${r.status} and cannot change`, 'Save a new draft instead.');
  }
  throw new ApiError(409, 'pricing.version_conflict', 'Someone else changed this draft', `Current version is ${r.currentVersion}. Reload and try again.`);
}

/** Service Studio price lists: drafts, publishing, history. */
export function pricingRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.listRuleSets, (_input, ctx) => listRuleSets(ctx.org().tx));
  route(endpoints.createDraftRuleSet, ({ body }, ctx) => createDraftRuleSet(ctx.org().tx, body.rules));
  route(endpoints.updateDraftRuleSet, async ({ params, body }, ctx) =>
    unwrap(await updateDraftRuleSet(ctx.org().tx, params.ruleSetId, body.version, body.rules)),
  );
  route(endpoints.publishRuleSet, async ({ params, body }, ctx) => unwrap(await publishRuleSet(ctx.org().tx, params.ruleSetId, body.version)));
}
