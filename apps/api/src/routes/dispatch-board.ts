import { endpoints } from '@lugsy/contracts';
import { boardFor, buildPlan, getDispatchSettings, setDispatchSettings } from '@lugsy/dispatch';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

/** The dispatch board: planning settings, building a day's routes, and the board itself. */
export function dispatchBoardRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.getDispatchSettings, async (_input, ctx) => getDispatchSettings(ctx.org().tx));

  route(endpoints.setDispatchSettings, async ({ body }, ctx) => {
    const r = await setDispatchSettings(ctx.org().tx, body);
    if (r.ok) return r.settings;
    if (r.reason === 'version_required') throw new ApiError(422, 'dispatch.settings_version_required', 'Send the version you last read to change the settings');
    throw new ApiError(409, 'dispatch.settings_version_conflict', 'Someone else changed the settings', `Current version is ${r.currentVersion}.`);
  });

  route(endpoints.buildPlan, async ({ body }, ctx) => {
    const { tx, principal } = ctx.org();
    await buildPlan(tx, { date: body.date, trigger: 'manual', builtBy: principal.userId, assign: body.assign });
    return boardFor(tx, body.date);
  });

  route(endpoints.getBoard, async ({ query }, ctx) => boardFor(ctx.org().tx, query.date));
}
