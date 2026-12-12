import { describe, expect, it } from 'vitest';
import { planDay, type PlanJob, type PlanSettings, type PlanShift } from '../src/index';
import cases from './regression-cases.json';

/*
 * The regression set: real-shaped days with the plan the engine must keep giving. A change to the
 * engine that moves any of these needs a deliberate update of the expected plans (and a version bump).
 */
describe('dispatch engine regression set', () => {
  for (const c of cases as Array<{ name: string; settings: PlanSettings; shifts: PlanShift[]; jobs: PlanJob[]; expected: { routes: Array<{ shiftId: string; jobs: string[] }>; unplaced: string[] } }>) {
    it(c.name, () => {
      const plan = planDay(c.shifts, c.jobs, c.settings);
      expect(plan.routes.map((r) => ({ shiftId: r.shiftId, jobs: r.stops.map((s) => s.jobId) }))).toEqual(c.expected.routes);
      expect(plan.unplaced.map((u) => u.jobId)).toEqual(c.expected.unplaced);
    });
  }
});
