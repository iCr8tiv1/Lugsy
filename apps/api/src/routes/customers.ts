import { endpoints } from '@lugsy/contracts';
import { addLocation, addVehicle, createCustomer, getCustomer, listCustomers, updateCustomer } from '@lugsy/booking';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

const notFound = () => new ApiError(404, 'customer.not_found', 'Customer not found');

/** Customers, vehicles and service locations. Access checks already ran in the router. */
export function customerRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.createCustomer, ({ body }, ctx) => createCustomer(ctx.org().tx, body));

  route(endpoints.listCustomers, ({ query }, ctx) => listCustomers(ctx.org().tx, query));

  route(endpoints.getCustomer, async ({ params }, ctx) => {
    const customer = await getCustomer(ctx.org().tx, params.customerId);
    if (!customer) throw notFound();
    return customer;
  });

  route(endpoints.updateCustomer, async ({ params, body }, ctx) => {
    const result = await updateCustomer(ctx.org().tx, params.customerId, body);
    if (result.ok) return result.customer;
    if (result.reason === 'not_found') throw notFound();
    throw new ApiError(409, 'customer.version_conflict', 'Someone else changed this customer', `Current version is ${result.currentVersion}. Reload and try again.`);
  });

  route(endpoints.addVehicle, async ({ params, body }, ctx) => {
    const vehicle = await addVehicle(ctx.org().tx, params.customerId, body);
    if (!vehicle) throw notFound();
    return vehicle;
  });

  route(endpoints.addLocation, async ({ params, body }, ctx) => {
    const location = await addLocation(ctx.org().tx, params.customerId, body);
    if (!location) throw notFound();
    return location;
  });
}
