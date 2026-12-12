# 0024. Route plans and the dispatch board

- Status: accepted
- Date: 2026-12-12

## Context
Jobs are booked into arrival windows, technicians have shifts and vans, and tires arrive at the hub.
Someone has to turn that into each technician's day: who goes where, in what order, and whether it
all fits. Dispatchers need to see the day at a glance and change it.

## Decision
- **A pure dispatch engine** (`engines/dispatch`, `dispatch-engine@1.0.0`) builds a day's routes. It is
  deterministic: times are passed in, ties break on ids, and it has a regression set like the quote
  engine.
  - Jobs a dispatcher has already assigned stay with that technician; the engine only orders them.
  - Every other job is inserted, earliest window first, where it adds the least driving, into a route
    whose shift covers it and whose van handles the wheel size.
  - Each arrival must fall inside the job's window, nobody already on a route may become late, and the
    day must end inside the shift (back home, if the van has one).
  - A job that fits nowhere is returned with the reason: `no_shift`, `van_cannot_handle` or `no_room`.
    A job whose address was erased adds a fourth reason, `no_location`.
- **Travel is estimated, not looked up.** Straight-line distance × a road factor ÷ an average speed,
  plus a buffer, all in the organization's planning settings (rules are data). Time on site is a base
  plus minutes per tire. A maps provider replaces the estimate behind an adapter once routes need it.
- **Plans are versioned.** Each build is a numbered plan for a date; the newest is current, and older ones
  are kept as history. Routes belong to a plan and a shift. A van is optional: a solo operator may drive
  their own vehicle.
- **Assigning follows the plan** (setting `autoAssign`, on by default). Jobs that can be assigned now go to
  their route's technician. Jobs still waiting for tires are routed but assigned when the tires arrive
  (worker `dispatch.assign_planned`), as long as the route's shift still stands. Plan assignment allows
  several jobs in one window, because the engine has checked the timing with travel. A dispatcher assigning
  by hand still gets the stricter one-job-per-window check.
- **Built automatically.** Every few minutes the workers look for organizations with shifts in the next two
  days. For each one that plans automatically (`autoPlan`, on by default) and whose planning time has
  passed (`planAt`, 18:00 local by default), tomorrow's plan is built, once. The workers' system role sees
  only which organizations have upcoming shifts. One organization's failure never stops the others.
  Dispatchers can rebuild any day: `POST /v1/dispatch/plans`.
- **The board** (`GET /v1/dispatch/board?date=`) shows the current plan's routes:
  - each technician and van
  - each stop's planned arrival, the job's live status, its window, and its city and map point (never
    the street address)
  - whether it is waiting for tires, and its open exceptions
  - jobs the plan could not place, with the reason, and jobs booked after the plan was built

  Clients poll it. Push updates come with live tracking.

## Consequences
"Tomorrow's routes are built automatically and show on the board" holds with no dispatcher action, and
dispatchers keep control: anything they assign stays put, and a rebuild only places what is unassigned.
Re-optimizing an assigned job means unassigning it first, which is deliberate.

## Not yet
- No road-network travel times, traffic, or live re-routing during the day.
- No drag-and-drop editing of routes. Dispatchers assign or reschedule jobs, then rebuild.
- The board is polled, not pushed.
- Breaks, lunch windows and van capacity in tire count are not modelled.

## Revisit when
Estimated drive times are measurably off (bring in a maps adapter), fleets grow past what insertion
planning handles well, or partners take routed work.
