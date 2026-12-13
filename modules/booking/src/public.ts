/**
 * Public interface of the booking module: customers, their vehicles and service locations.
 * Functions take the request's tenant transaction (Tx) from the API.
 */
export {
  createCustomer,
  listCustomers,
  getCustomer,
  updateCustomer,
  addVehicle,
  addLocation,
  updateVehicle,
  updateLocation,
  removeVehicle,
  removeLocation,
  eraseCustomer,
  getJobSite,
  planningFacts,
  jobListLabels,
  type CreateResult,
  type UpdateResult,
  type ChildUpdateResult,
} from './app/customers';
export { cellsFor, DISPATCH_RESOLUTION, DEMAND_RESOLUTION } from './domain/geo';
export { searchWords, prefixRange } from './domain/search';
export { getBookingPage, setBookingPage, orgForBookingPage, type SetPageResult } from './app/booking-pages';
export {
  findOnlineBookingByKey,
  getOnlineBooking,
  startOnlineBooking,
  attachCardSetup,
  markOnlineBookingConfirmed,
  markOnlineBookingFailed,
  publicView,
  orgsWithAbandonedBookings,
  expireAbandonedBookings,
  type OnlineBookingDetails,
  type OnlineBookingRecord,
  type StartOnlineBooking,
} from './app/online-bookings';
