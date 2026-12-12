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
  type UpdateResult,
} from './app/customers';
export { cellsFor, DISPATCH_RESOLUTION, DEMAND_RESOLUTION } from './domain/geo';
