import { decideSuggestion, listSuggestions, refreshSuggestions } from './intel';
import { getMeta } from './meta';
import { getMe, getMyAccess } from './me';
import { buildPlan, getBoard, getDispatchSettings, setDispatchSettings } from './dispatch-board';
import {
  cancelSupplierOrder,
  confirmSupplierOrder,
  createDistributorAccount,
  createStockLocation,
  getOnHand,
  getSupplierOrder,
  listDistributorAccounts,
  listExceptions,
  listStockLocations,
  listSupplierOrders,
  orderTiresForJob,
  loadStock,
  receiveSupplierOrder,
  resolveException,
} from './supply';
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
import { assignJob, createJob, getJob, getJobCandidates, getJobSite, listJobs, rescheduleJob, transitionJob } from './jobs';
import { completeTestPayment, createJobPayment, getJobLedger, getPaymentAccount, listJobPayments, requestRefund, setPaymentAccount } from './payments';
import {
  acceptInvitation,
  createInvitation,
  createOrganization,
  declineInvitation,
  getOrganization,
  listInvitations,
  listMembers,
  listMyInvitations,
  listRoles,
  revokeInvitation,
  updateMember,
  updateOrganization,
} from './organizations';
import {
  completeTestCard,
  geocodeBookingAddress,
  confirmOnlineBooking,
  createOnlineBooking,
  createTireOffer,
  getBookingPage,
  getBookingSite,
  getBookingVehicleCatalog,
  getOnlineBooking,
  listBookingOffers,
  listBookingVehicles,
  listBookingWindows,
  listTireOffers,
  setBookingPage,
  updateTireOffer,
} from './online-booking';
import { completeMedia, createMedia, getChecklist, getTechDay, listMedia, recordProgress, recordStep, sendPings } from './field';
import { getTracking } from './tracking';
import { listJobMessages } from './messages';
import { cancelShift, clockIn, clockOut, createShift, createVan, listShifts, listTechnicians, listVans, updateShift, updateVan } from './dispatch';

/** Every public API operation. Add new endpoints here; the API, OpenAPI and SDK all read this map. */
export const endpoints = {
  listSuggestions,
  decideSuggestion,
  refreshSuggestions,
  completeTestCard,
  geocodeBookingAddress,
  listTechnicians,
  getMyAccess,
  getTracking,
  listJobMessages,
  completeMedia,
  createMedia,
  getChecklist,
  getTechDay,
  listMedia,
  recordProgress,
  recordStep,
  sendPings,
  loadStock,
  buildPlan,
  getBoard,
  getDispatchSettings,
  setDispatchSettings,
  cancelSupplierOrder,
  confirmSupplierOrder,
  createDistributorAccount,
  createStockLocation,
  getOnHand,
  getSupplierOrder,
  listDistributorAccounts,
  listExceptions,
  listStockLocations,
  listSupplierOrders,
  orderTiresForJob,
  receiveSupplierOrder,
  resolveException,
  acceptInvitation,
  createInvitation,
  createOrganization,
  declineInvitation,
  getOrganization,
  listInvitations,
  listMembers,
  listMyInvitations,
  listRoles,
  revokeInvitation,
  updateMember,
  updateOrganization,
  confirmOnlineBooking,
  createOnlineBooking,
  createTireOffer,
  getBookingPage,
  getBookingSite,
  getOnlineBooking,
  listBookingOffers,
  listBookingVehicles,
  getBookingVehicleCatalog,
  listBookingWindows,
  listTireOffers,
  setBookingPage,
  updateTireOffer,
  createJobPayment,
  getJobLedger,
  completeTestPayment,
  getPaymentAccount,
  listJobPayments,
  requestRefund,
  setPaymentAccount,
  cancelShift,
  clockIn,
  clockOut,
  createShift,
  createVan,
  getJobCandidates,
  getJobSite,
  listShifts,
  listVans,
  updateShift,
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
export * from './payments';
export * from './online-booking';
export * from './organizations';
export * from './supply';
export * from './dispatch-board';
export * from './field';
export * from './tracking';
export * from './messages';
export * from './intel';
