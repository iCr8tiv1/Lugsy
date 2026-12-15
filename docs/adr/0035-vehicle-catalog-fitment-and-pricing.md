# 0035 — The vehicle catalog: fitment, tires, wheels and catalog pricing

Status: accepted · 2026-12-14

## Context

Customers book by typing the tire size from their sidewall. Most do not know it, and a company can only
sell the tires it has added one by one (tire offers, ADR 0021). The owner asked for a catalog that shows
the tires and wheels that fit the vehicle the customer picks.

That needs vehicle fitment (which tire sizes, bolt pattern, hub bore and wheel ranges a year, make, model
and trim takes), a catalog of tires and wheels with prices, and the rules that match the two. The owner
chose:

- a provider-neutral build that runs on a sample catalog until a provider is signed up;
- wheels and wheel-and-tire packages, not just tires;
- the whole catalog sold at each company's markup rules, rather than only a hand-picked list;
- the booking site first.

Providers looked at (December 2026):

| Provider | Covers | Terms that matter |
| --- | --- | --- |
| Tirelibrary (Tireweb) | 240,000+ tires, year/make/model/trim fitment, no wheels | $250/month; keys per company; multi-company use to be confirmed |
| Wheel-Size.com | tire and wheel fitment for 60,000+ trims | subscription for the subscriber's own apps only; serving many companies needs a separate partnership agreement; only the catalog endpoints may be stored |
| DriveRightData | fitment, tire and wheel catalogs | enterprise pricing by quote |

## Decision

1. **Global reference data, like `catalog.tire_products`.**
   - `catalog.sources`, `catalog.vehicles` (one row per year, make, model and trim, with hub and wheel
     ranges), `catalog.vehicle_sizes`, `catalog.wheel_products`, and list prices on `catalog.tire_products`.
   - No `org_id`: companies read them and never write them. Tests prove the app login is refused.
   - Every row names its source and the source's own id. A source's rows it stops sending are switched off,
     never deleted, because quotes and jobs point at them.
2. **A sync, not live calls.** The workers' catalog loop (`FITMENT_PROVIDER`) brings a source up to date:
   - It runs at start and every 24 hours, in one transaction, as the system role, one worker at a time.
   - A source that sends no vehicles or no tires is refused, so it can never switch the whole catalog off.
   - A provider whose terms forbid storing its data gets a live adapter instead, decided when it is signed up.
3. **Behind an adapter** (`adapters/fitment-data`). The `sample` source is common US vehicles with factory
   specs and real tires and wheels with their published sizes, load and speed ratings, UTQG, offsets, bores
   and load ratings, researched from US retailers (sources listed in `sample-tires.ts` and `sample-wheels.ts`).
   - Prices are a retailer's published price where one was found, and otherwise estimated from the same
     line's published price by rim and width. They are sample prices all the same.
   - Every factory size in the sample has at least three tires that carry its load (a test checks it).
   - The booking site labels it as a sample.
   - Production refuses it: its default is `none`.
4. **A pure fitment engine** (`engines/fitment`, `fitment-engine@1.0.0`, with a regression set):
   - Tires: the vehicle's factory and optional sizes, never below the factory load index.
   - Wheels: same bolt pattern, a bore at least the hub's (a hub ring when wider), and diameter, width and
     offset inside the vehicle's ranges.
   - Packages: the size on the wheel's diameter that suits its width (rim 70–90% of the section) and is
     closest to the factory overall diameter, within ±3%.
   - Light-truck sizes only pair with light-truck sizes. Staggered vehicles get tires by axle and no wheels
     in v1.
5. **Prices are data.** The price list gains an optional `catalog` section:
   - tire and wheel markup on the list price, in basis points, and rounding (cent, dollar, .99);
   - wheel fitting per wheel, and featured brands.
   - It is frozen with the version, as every price is.
   - Quote engine v1.1 adds wheels on their own and packages, with no disposal because the customer keeps
     the old set. It prices tires alone exactly as v1.0 did.
6. **The booking site.** Behind the `catalog_vehicle_search` flag, and only when the published price list
   has catalog prices:
   - The customer picks year, make, model and trim, then sees the tires that fit each size, featured brands
     first, each priced in full.
   - Booking a catalog tire is re-priced when the card is saved, like any booking, and refused if the price
     moved.
   - The customer's vehicle keeps the catalog reference (`fitment_provider`, `fitment_id`).
   - Typing the tire size still works.
7. **Wheels behind `catalog_wheels`.** The API already returns priced wheels and packages, but they stay off
   until step 23 carries wheel lines through quotes, jobs, supply orders and the install checklist.

8. **Product pictures.** A product's photo comes from its catalog source.
   - The sync keeps only https addresses and drops anything else without failing.
   - Sites show the photo lazily, with no referrer.
   - With no photo, or a photo that fails to load, the site draws the product from its own facts:
     - a tire's tread by season;
     - a wheel's finish colours, spoke style (stable per model) and the vehicle's lug count.
   - Drawings are labelled as illustrations for screen readers and never imitate a brand's design.
   - The sample catalog has no photos: its tires and wheels are real products whose photos belong to their
     makers, so they show as drawings until a licensed provider's photos sync.
   - Photos are linked, not copied. Whether a provider's photos are copied into LUGSY's own storage is
     decided by its terms when it is signed up.

## Consequences

- Picking a provider is a configuration change plus one adapter file. Nothing else changes.
- Catalog rows are global, so there are no per-company catalog events. The sync reports through a trace
  span (`catalog.sync`) and a metric (`lugsy.catalog.synced`).
- One source is read at a time: a provider's once one has synced, else the sample.
- Step 23 (wheel orders) changes the supply schema: order lines and stock moves name a tire or a wheel.
