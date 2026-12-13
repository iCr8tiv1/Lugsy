import { endpoints } from '@lugsy/contracts';
import { listExceptions, resolveException } from '@lugsy/jobs';
import {
  DistributorError,
  cancelSupplierOrder,
  confirmSupplierOrder,
  createDistributorAccount,
  createStockLocation,
  getSupplierOrder,
  listDistributorAccounts,
  listStockLocations,
  listSupplierOrders,
  onHand,
  orderTiresForJob,
  loadStock,
  receiveSupplierOrder,
} from '@lugsy/supply';
import type { ApiDeps } from '../deps';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

const orderNotFound = () => new ApiError(404, 'supply.order_not_found', 'Tire order not found');
const orderConflict = (v: number) => new ApiError(409, 'supply.version_conflict', 'Someone else changed this order', `Current version is ${v}. Reload and try again.`);

/** Supply: distributor accounts, stock locations, tire orders, receiving, stock; and job exceptions. */
export function supplyRoutes(route: ReturnType<typeof createRouter>, deps: ApiDeps): void {
  route(endpoints.listDistributorAccounts, async (_input, ctx) => ({ items: await listDistributorAccounts(ctx.org().tx) }));

  route(endpoints.createDistributorAccount, async ({ body }, ctx) => {
    const r = await createDistributorAccount(ctx.org().tx, deps.distributors, body);
    if (r.ok) return r.account;
    if (r.reason === 'unknown_distributor') {
      throw new ApiError(422, 'supply.unknown_distributor', 'No connection for that distributor key', `Available: ${Object.keys(deps.distributors).join(', ')}.`);
    }
    throw new ApiError(409, 'supply.duplicate_account', 'That distributor account is already set up');
  });

  route(endpoints.listStockLocations, async (_input, ctx) => ({ items: await listStockLocations(ctx.org().tx) }));

  route(endpoints.createStockLocation, async ({ body }, ctx) => {
    const r = await createStockLocation(ctx.org().tx, body);
    if (r.ok) return r.location;
    if (r.reason === 'van_required') throw new ApiError(422, 'supply.van_required', 'A van location needs its van');
    throw new ApiError(404, 'van.not_found', 'Van not found');
  });

  route(endpoints.listSupplierOrders, async ({ query }, ctx) => {
    const r = await listSupplierOrders(ctx.org().tx, query);
    if (!r.ok) throw new ApiError(400, 'request.bad_cursor', 'That page link is not valid', 'Start again from the first page.');
    return { items: r.items, nextCursor: r.nextCursor };
  });

  route(endpoints.getSupplierOrder, async ({ params }, ctx) => {
    const order = await getSupplierOrder(ctx.org().tx, params.orderId);
    if (!order) throw orderNotFound();
    return order;
  });

  route(endpoints.orderTiresForJob, async ({ params }, ctx) => {
    let r: Awaited<ReturnType<typeof orderTiresForJob>>;
    try {
      r = await orderTiresForJob(ctx.org().tx, deps.distributors, params.jobId);
    } catch (e) {
      if (e instanceof DistributorError) throw new ApiError(502, 'supply.distributor_error', 'The distributor did not take the order', 'Nothing was recorded; try again.');
      throw e;
    }
    if (r.ok) return r.order;
    switch (r.reason) {
      case 'job_not_found':
        throw new ApiError(404, 'job.not_found', 'Job not found');
      case 'job_not_orderable':
        throw new ApiError(409, 'supply.job_not_orderable', `A ${r.status} job does not need tires ordered`);
      case 'already_ordered':
        throw new ApiError(409, 'supply.already_ordered', 'This job’s tires are already on order', undefined, [{ type: 'supplier_order', id: r.orderId }]);
      case 'no_account':
        throw new ApiError(409, 'supply.no_account', 'Add a default distributor account first');
      case 'no_hub':
        throw new ApiError(409, 'supply.no_hub', 'Add a default hub for deliveries first');
      case 'no_tires':
        throw new ApiError(409, 'supply.no_tires', 'This job has no tires to order');
      case 'distributor_unavailable':
        throw new ApiError(409, 'supply.distributor_unavailable', 'The default account’s distributor connection is not available here');
      case 'unmatched':
        throw new ApiError(409, 'supply.tires_unmatched', 'Some tires are not in the catalog, so they cannot be ordered', `${r.lines} line(s); a tires_unmatched exception is open on the job.`);
    }
  });

  route(endpoints.confirmSupplierOrder, async ({ params, body }, ctx) => {
    const r = await confirmSupplierOrder(ctx.org().tx, params.orderId, body);
    if (r.ok) return r.order;
    switch (r.reason) {
      case 'not_found':
        throw orderNotFound();
      case 'not_confirmable':
        throw new ApiError(409, 'supply.not_confirmable', `A ${r.status} order cannot be confirmed`);
      case 'version_conflict':
        throw orderConflict(r.currentVersion);
      case 'unknown_lines':
        throw new ApiError(422, 'supply.not_on_order', 'Costs given for tires not on this order', r.productIds.join(', '));
    }
  });

  route(endpoints.loadStock, async ({ body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await loadStock(tx, body, principal.userId);
    if (r.ok) return r.load;
    switch (r.reason) {
      case 'location_not_found':
        throw new ApiError(404, 'supply.location_not_found', 'Stock location not found', 'Load between your hubs and vans.');
      case 'job_not_found':
        throw new ApiError(404, 'job.not_found', 'Job not found');
      case 'unknown_barcode':
        throw new ApiError(422, 'supply.unknown_barcode', 'No tire in the catalog has that barcode', `Barcode ${r.upc}.`);
      case 'unknown_product':
        throw new ApiError(422, 'supply.unknown_product', 'That tire is not in the catalog', undefined, [{ type: 'tire_product', id: r.productId }]);
    }
  });

  route(endpoints.receiveSupplierOrder, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await receiveSupplierOrder(tx, params.orderId, body.items, principal.userId);
    if (r.ok) return r.order;
    switch (r.reason) {
      case 'not_found':
        throw orderNotFound();
      case 'not_receivable':
        throw new ApiError(409, 'supply.not_receivable', `A ${r.status} order cannot be received`);
      case 'unknown_barcode':
        throw new ApiError(422, 'supply.unknown_barcode', 'That barcode is not in the tire catalog', r.upc);
      case 'not_on_order':
        throw new ApiError(422, 'supply.not_on_order', 'That tire is not on this order', r.productId || undefined);
      case 'too_many':
        throw new ApiError(422, 'supply.too_many', 'More tires than are still due on this order', `${r.remaining} still due.`);
    }
  });

  route(endpoints.cancelSupplierOrder, async ({ params, body }, ctx) => {
    const r = await cancelSupplierOrder(ctx.org().tx, deps.distributors, params.orderId, body.version, 'staff_cancelled');
    if (r.ok) return r.order;
    if (r.reason === 'not_found') throw orderNotFound();
    if (r.reason === 'version_conflict') throw orderConflict(r.currentVersion);
    throw new ApiError(409, 'supply.not_cancellable', `A ${r.status} order cannot be cancelled`);
  });

  route(endpoints.getOnHand, async ({ query }, ctx) => ({ items: await onHand(ctx.org().tx, query.locationId ?? null) }));

  route(endpoints.listExceptions, async ({ query }, ctx) => {
    const r = await listExceptions(ctx.org().tx, query);
    if (!r.ok) throw new ApiError(400, 'request.bad_cursor', 'That page link is not valid', 'Start again from the first page.');
    return { items: r.items, nextCursor: r.nextCursor };
  });

  route(endpoints.resolveException, async ({ params, body }, ctx) => {
    const { tx, principal } = ctx.org();
    const r = await resolveException(tx, params.exceptionId, body, principal.userId);
    if (r.ok) return r.exception;
    if (r.reason === 'not_found') throw new ApiError(404, 'exception.not_found', 'Exception not found');
    if (r.reason === 'not_open') throw new ApiError(409, 'exception.not_open', `This exception is already ${r.status}`);
    throw new ApiError(409, 'exception.version_conflict', 'Someone else changed this exception', `Current version is ${r.currentVersion}.`);
  });
}
