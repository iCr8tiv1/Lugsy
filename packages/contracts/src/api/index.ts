import { getMeta } from './meta';
import { getMe } from './me';
import {
  addLocation,
  addVehicle,
  createCustomer,
  eraseCustomer,
  getCustomer,
  listCustomers,
  removeLocation,
  removeVehicle,
  updateCustomer,
  updateLocation,
  updateVehicle,
} from './customers';
import { createDraftRuleSet, listRuleSets, previewRuleSet, publishRuleSet, updateDraftRuleSet } from './service-studio';
import { acceptQuote, createQuote, getQuote, listQuotes, voidQuote } from './quotes';
import { assignJob, createJob, getJob, getJobSite, listJobs, rescheduleJob, transitionJob } from './jobs';
import { cancelShift, clockIn, clockOut, createShift, createVan, listShifts, listVans, updateVan } from './dispatch';

/** Every public API operation. Add new endpoints here; the API, OpenAPI and SDK all read this map. */
export const endpoints = {
  cancelShift,
  clockIn,
  clockOut,
  createShift,
  createVan,
  getJobSite,
  listShifts,
  listVans,
  updateVan,
  assignJob,
  createJob,
  getJob,
  listJobs,
  rescheduleJob,
  transitionJob,
  acceptQuote,
  createDraftRuleSet,
  createQuote,
  getQuote,
  listQuotes,
  listRuleSets,
  publishRuleSet,
  updateDraftRuleSet,
  voidQuote,
  addLocation,
  addVehicle,
  createCustomer,
  eraseCustomer,
  getCustomer,
  getMe,
  getMeta,
  listCustomers,
  previewRuleSet,
  removeLocation,
  removeVehicle,
  updateCustomer,
  updateLocation,
  updateVehicle,
} as const;
export type Endpoints = typeof endpoints;
export type OperationId = keyof Endpoints;

export * from './endpoint';
export * from './customers';
export * from './me';
export * from './meta';
export * from './service-studio';
export * from './quotes';
export * from './jobs';
export * from './dispatch';
