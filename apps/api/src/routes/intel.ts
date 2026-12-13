import { endpoints } from '@lugsy/contracts';
import { decideSuggestion, listSuggestions, refreshSuggestions } from '@lugsy/intel';
import type { ApiDeps } from '../deps';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

/** Intelligence v0 (ADR 0029): the office's suggestions and its decisions on them. */
export function intelRoutes(route: ReturnType<typeof createRouter>, deps: ApiDeps): void {
  route(endpoints.listSuggestions, async ({ query }, ctx) => ({ items: await listSuggestions(ctx.org().tx, query) }));

  route(endpoints.refreshSuggestions, async (_input, ctx) => refreshSuggestions(ctx.org().tx, new Date(deps.now())));

  route(endpoints.decideSuggestion, async ({ params, body }, ctx) => {
    const r = await decideSuggestion(ctx.org().tx, params.suggestionId, body);
    if (r.ok) return r.suggestion;
    switch (r.reason) {
      case 'not_found':
        throw new ApiError(404, 'suggestion.not_found', 'Suggestion not found');
      case 'already_decided':
        throw new ApiError(409, 'suggestion.already_decided', r.status === 'expired' ? 'This suggestion no longer applies' : 'Someone already decided this suggestion', 'Reload to see the current suggestions.');
      case 'version_conflict':
        throw new ApiError(409, 'suggestion.version_conflict', 'This suggestion changed since you read it', `Current version is ${r.currentVersion}. Reload and try again.`);
    }
  });
}
