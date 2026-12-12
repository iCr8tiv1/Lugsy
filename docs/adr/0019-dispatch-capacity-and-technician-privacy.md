# 0019. Dispatch owns capacity; technicians see only their own customers

- Status: accepted
- Date: 2026-12-11

## Context
Step 08 let a technician be assigned overlapping jobs, or jobs outside any shift, and let technicians
browse every customer. Both must be closed before the fleet grows and before partner technicians join.

## Decision
- **Shifts are the unit of capacity.** The database refuses overlapping shifts for one technician and
  double-booked vans (exclusion constraints), so two dispatchers planning at once cannot create a
  conflict. Shifts are at most 16 hours. A van cannot leave service while upcoming shifts use it.
- **A job is assigned only inside one shift that covers its whole window, and never on top of another
  active job** of the same technician. The check runs under a per-technician lock, so two simultaneous
  assignments cannot both pass. The job takes the shift's van. Rescheduling applies the same rule and can
  hand the job to another technician in the same step. A shift with jobs in it cannot be cancelled.
- **Dispatch owns this rule.** `@lugsy/dispatch` reads shifts itself and asks `@lugsy/jobs` for a
  technician's overlapping jobs; `@lugsy/jobs` knows nothing of shifts. Assign and reschedule go through
  dispatch. This keeps module dependencies one-way (dispatch → jobs → quote, booking → core), and it is
  where routing will live.
- **Technicians no longer hold `customers.read`.** They see a customer, vehicle and location only through
  `GET /v1/jobs/{id}/site`: for a job assigned to them, while it is assigned, en route, on site or
  installed. Dispatchers and managers keep full access. An erased customer shows as erased, with no
  contact, plate or address.
- **Ids keep their order inside a millisecond** (migration 0014, RFC 9562 method 3). Found while
  building this step: events written in one transaction could read back out of order.

## Consequences
Capacity conflicts are impossible rather than merely warned about. Technicians handle the minimum
customer data their work needs, which partner technicians will require. Clients show the job site screen
from `/site` instead of the customer screens.

## Revisit when
Routing and travel time arrive (a job must also fit the drive between stops), or partner companies
perform jobs (their technicians' access goes through assignments, not membership).
