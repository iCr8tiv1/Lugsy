# 0023. Supply: ordering a job's tires, deadlines, and receiving at the hub

- Status: accepted
- Date: 2026-12-12

## Context
A booked job needs its tires in the hub before its window. Someone (or something) has to order them
from a distributor, the order has to be confirmed and arrive on time, and a late order has to reach a
person before the technician turns up without tires.

## Decision
- **Distributors sit behind a port** (`DistributorPort` in supply, implemented in
  `adapters/distributors`). Each distributor account names its connection by key:
  - `manual` works with any distributor from day one. LUGSY creates the order and tracks its deadlines;
    staff place it on the distributor's site and record the confirmation (order number, promised date,
    costs).
  - `test` is an in-memory integrated distributor for development and tests. It is refused in production.

  An aggregator connection is added as a new key once one is chosen and credentials exist. Business
  code does not change.
- **Ordering.** A booked job's tires are ordered from the organization's default account, delivered to
  its default hub, one line per catalog tire. An account with auto-ordering on orders automatically when a
  job is booked (the `supply.auto_order` worker); staff can also order from the API. A job has at most one
  live order. Ordering moves the job to `tires_ordered`. A tire the catalog does not know cannot be ordered:
  it opens a `tires_unmatched` exception on the job instead of guessing.
- **Retry-safe ordering.** The distributor call happens inside the transaction that records the order, with
  an idempotency key made from the job and its attempt number. If anything fails, nothing is recorded, and
  the retry reuses the key, so an integrated distributor never receives the order twice. Distributor failures
  surface as `DistributorError` (502 in the API, a retry in the worker).
- **Deadlines** are counted back from the job's window using the account's lead times: confirmed a day
  before and tires in three hours before, by default. A job booked late still gets at least an hour.
  A worker checks every few minutes. An order past a deadline is flagged once, and a `tires_late` exception
  opens on its job, saying which deadline passed. The tires arriving, or the order being cancelled, close it.
  The workers' system role can see only which organizations have late orders; the flagging runs inside each
  organization, with events.
- **Receiving.** Staff or technicians scan tires in by barcode (UPC) or catalog product. Only what was
  ordered can be received, never more, and a barcode the catalog does not know is refused. Each scan is an
  append-only stock move from the distributor's location to the hub, tagged to the job and to who scanned it.
  When the whole order is in, the job moves to `tires_received`. On-hand stock is derived from the moves,
  never typed.
- **Cancelling.** Staff can cancel an order that has not arrived. A cancelled job's order is cancelled
  automatically. An integrated distributor is told; for a manual one, the answer says that staff must cancel
  it with the distributor. A job whose order was cancelled can be ordered again.
- **Job exceptions** (`/v1/exceptions`) are where late and unmatched tires show up for dispatchers. There is
  at most one open exception of each kind per job. Resolving or dismissing one needs `jobs.manage`.

## Consequences
The pilot can run with any distributor through the manual connection, and LUGSY still watches every
deadline and records every tire that comes in. The integrated path is fully exercised by the test
distributor, so adding a real aggregator is an adapter, not a redesign.

## Not yet
- No real aggregator yet: choosing one and getting credentials comes first.
- Unmatched tires are not matched to the catalog automatically. Staff re-quote with a catalog tire, or order
  outside LUGSY and dismiss the exception.
- Loading tires onto vans and installing them as stock moves comes with the tech app. So do returns and
  disposal of old casings.
- Costs are recorded on orders but not yet posted to the ledger (cost of goods) or used for margins.

## Revisit when
An aggregator is chosen, partner companies stock their own tires, or vans carry their own inventory.
