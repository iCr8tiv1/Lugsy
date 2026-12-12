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
  clock,
  availability,
  assignTechnician,
  rescheduleWithCapacity,
  type VanUpdateResult,
  type CreateShiftResult,
  type CancelShiftResult,
  type ClockResult,
  type Availability,
} from './app/dispatch';
