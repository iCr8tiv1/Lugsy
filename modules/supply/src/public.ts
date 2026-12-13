/**
 * Public interface of the supply module: distributor accounts, stock locations, tire orders with
 * deadlines, receiving, and on-hand stock.
 */
export {
  listDistributorAccounts,
  createDistributorAccount,
  listStockLocations,
  createStockLocation,
  getSupplierOrder,
  listSupplierOrders,
  orderTiresForJob,
  autoOrderTiresForJob,
  confirmSupplierOrder,
  receiveSupplierOrder,
  cancelSupplierOrder,
  cancelOrderForCancelledJob,
  orgsWithLateOrders,
  flagLateOrders,
  onHand,
  stockUsage,
  type CreateAccountResult,
  type CreateLocationResult,
  type OrderForJobResult,
  type ConfirmResult,
  type ReceiveResult,
  type CancelResult,
} from './app/supply';
export { deadlines, DistributorError, type DistributorPort, type Distributors } from './domain/gateway';
export { loadStock, recordInstall, type LoadResult, type InstallResult } from './app/van-stock';
