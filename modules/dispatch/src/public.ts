/**
 * Public interface of the dispatch module: vans, shifts, and capacity-checked assignment.
 * Assign and reschedule jobs through here, not through @lugsy/jobs directly.
 */
export {
  listVans,
  createVan,
  updateVan,
  listShifts,
  createShift,
  cancelShift,
  updateShift,
  candidatesFor,
  clock,
  availability,
  assignTechnician,
  rescheduleWithCapacity,
  type VanUpdateResult,
  type CreateShiftResult,
  type CancelShiftResult,
  type UpdateShiftResult,
  type ClockResult,
  type Availability,
} from './app/dispatch';
export { rimInches, largestRim, vanHandles } from './domain/fit';
export {
  bookableWindows,
  holdWindow,
  releaseHold,
  takeHoldForJob,
  type WindowSettings,
  type HoldResult,
  type TakeHoldResult,
} from './app/booking-capacity';
export { localDay, nextDay, onGrid, windowGrid } from './domain/windows';
export {
  getDispatchSettings,
  setDispatchSettings,
  buildPlan,
  assignPlannedJob,
  orgsWithUpcomingShifts,
  planTomorrowIfDue,
  boardFor,
  type SetSettingsResult,
  type BuildPlanOptions,
} from './app/planning';
export { recordPings, techDay, maintainPingPartitions, type PingOutcome } from './app/field';
export { trackJob, phaseOf, FRESH_POSITION_MS } from './app/tracking';
