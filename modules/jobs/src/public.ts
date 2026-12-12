/**
 * Public interface of the jobs module: jobs booked from quotes and moved through their lifecycle.
 */
export {
  createJob,
  bookQuote,
  jobsNeedingTime,
  jobIdsForCustomer,
  jobSupplyFacts,
  jobsForPlanning,
  jobsOnDay,
  assignFromPlan,
  type PlanAssignResult,
  markTiresOrdered,
  markTiresReceived,
  type BookQuoteResult,
  getJob,
  listJobs,
  transitionJob,
  assignJob,
  rescheduleJob,
  assignedJobsOverlapping,
  updateVanForJobs,
  jobPaymentFacts,
  markPaid,
  getJobSite,
  ACTIVE_STATUSES,
  type JobSiteResult,
  type CreateJobResult,
  type TransitionResult,
  type AssignResult,
  type RescheduleResult,
} from './app/jobs';
export { decideTransition, nextStatuses, type TransitionRule, type TransitionDecision } from './domain/transitions';
export { openException, listExceptions, resolveException, resolveOpenException, openExceptionCodes, type ResolveResult } from './app/exceptions';
