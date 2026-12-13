import { endpoints } from '@lugsy/contracts';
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
  type ChildUpdateResult,
} from '@lugsy/booking';
import type { ApiDeps } from '../deps';
import { ApiError } from '../errors';
import { pointFor } from '../maps';
import type { createRouter } from '../router';

const customerNotFound = () => new ApiError(404, 'customer.not_found', 'Customer not found');
const possibleDuplicate = (existing: string[]) =>
  new ApiError(
    409,
    'customer.possible_duplicate',
    'A customer with this phone or email is already on file',
    'Use the existing customer, or send allowDuplicate: true to go ahead anyway.',
    existing.map((id) => ({ type: 'customer', id })),
  );
const conflict = (what: string, current: number) =>
  new ApiError(409, `${what}.version_conflict`, `Someone else changed this ${what}`, `Current version is ${current}. Reload and try again.`);

function unwrap<T>(what: 'vehicle' | 'location', r: ChildUpdateResult<T>): T {
  if (r.ok) return r.value;
  if (r.reason === 'not_found') throw new ApiError(404, `${what}.not_found`, `${what === 'vehicle' ? 'Vehicle' : 'Location'} not found`);
  throw conflict(what, r.currentVersion);
}

/** Customers, vehicles and service locations. Access checks already ran in the router. */
export function customerRoutes(route: ReturnType<typeof createRouter>, deps: Pick<ApiDeps, 'geocoder'>): void {
  route(endpoints.createCustomer, async ({ body }, ctx) => {
    const r = await createCustomer(ctx.org().tx, body);
    if (r.ok) return r.customer;
    throw possibleDuplicate(r.existing);
  });

  route(endpoints.listCustomers, ({ query }, ctx) => listCustomers(ctx.org().tx, query));

  route(endpoints.getCustomer, async ({ params }, ctx) => {
    const customer = await getCustomer(ctx.org().tx, params.customerId);
    if (!customer) throw customerNotFound();
    return customer;
  });

  route(endpoints.updateCustomer, async ({ params, body }, ctx) => {
    const r = await updateCustomer(ctx.org().tx, params.customerId, body);
    if (r.ok) return r.customer;
    if (r.reason === 'not_found') throw customerNotFound();
    if (r.reason === 'erased') throw new ApiError(410, 'customer.erased', 'This customer’s details were erased');
    if (r.reason === 'possible_duplicate') throw possibleDuplicate(r.existing);
    throw conflict('customer', r.currentVersion);
  });

  route(endpoints.addVehicle, async ({ params, body }, ctx) => {
    const vehicle = await addVehicle(ctx.org().tx, params.customerId, body);
    if (!vehicle) throw customerNotFound();
    return vehicle;
  });

  route(endpoints.updateVehicle, async ({ params, body }, ctx) =>
    unwrap('vehicle', await updateVehicle(ctx.org().tx, params.customerId, params.vehicleId, body)),
  );

  route(endpoints.removeVehicle, async ({ params }, ctx) => {
    const removed = await removeVehicle(ctx.org().tx, params.customerId, params.vehicleId);
    if (!removed) throw new ApiError(404, 'vehicle.not_found', 'Vehicle not found');
    return removed;
  });

  route(endpoints.addLocation, async ({ params, body }, ctx) => {
    // No point given: look the address up, so the office can add an address by typing it (ADR 0030).
    const point = body.lat !== undefined && body.lng !== undefined ? { lat: body.lat, lng: body.lng } : await pointFor(deps.geocoder, body.address);
    const location = await addLocation(ctx.org().tx, params.customerId, { ...body, ...point });
    if (!location) throw customerNotFound();
    return location;
  });

  route(endpoints.updateLocation, async ({ params, body }, ctx) =>
    unwrap('location', await updateLocation(ctx.org().tx, params.customerId, params.locationId, body)),
  );

  route(endpoints.removeLocation, async ({ params }, ctx) => {
    const removed = await removeLocation(ctx.org().tx, params.customerId, params.locationId);
    if (!removed) throw new ApiError(404, 'location.not_found', 'Location not found');
    return removed;
  });

  route(endpoints.eraseCustomer, async ({ params }, ctx) => {
    const erased = await eraseCustomer(ctx.org().tx, params.customerId);
    if (!erased) throw customerNotFound();
    return erased;
  });
}
