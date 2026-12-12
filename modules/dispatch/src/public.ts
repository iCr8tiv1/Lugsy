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
