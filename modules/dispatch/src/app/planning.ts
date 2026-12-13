import { DispatchSettingsValues, type Board } from '@lugsy/contracts';
import { planningFacts } from '@lugsy/booking';
import { emit, lockFor, organizationProfile, type Tx } from '@lugsy/core';
import { planDay, type PlanJob, type PlanShift } from '@lugsy/dispatch-engine';
import { assignFromPlan, jobsForPlanning, jobsOnDay, openExceptionCodes } from '@lugsy/jobs';
import { largestRim } from '../domain/fit';
import { localDay, localMidnight, localTime, nextDay } from '../domain/windows';

/*
 * Route plans and the dispatch board. A plan is one build of a day's routes by the dispatch engine;
 * building again supersedes it. Assigning follows the plan: jobs that can be assigned now are given to
 * their route's technician; jobs still waiting for tires are given theirs when the tires arrive.
 */

const iso = (t: number | Date) => new Date(t).toISOString();

// Settings ------------------------------------------------------------------

export async function getDispatchSettings(tx: Tx): Promise<DispatchSettingsValues & { version: number }> {
  const { rows } = await tx.query<{ settings: unknown; version: number }>('select settings, version from dispatch.settings');
  return { ...DispatchSettingsValues.parse(rows[0]?.settings ?? {}), version: rows[0]?.version ?? 0 };
}

export type SetSettingsResult =
  | { ok: true; settings: DispatchSettingsValues & { version: number } }
  | { ok: false; reason: 'version_required' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

export async function setDispatchSettings(tx: Tx, input: DispatchSettingsValues & { version?: number | undefined }): Promise<SetSettingsResult> {
  const { version, ...values } = input;
  const current = (await tx.query<{ version: number }>('select version from dispatch.settings for update')).rows[0];
  const json = JSON.stringify(DispatchSettingsValues.parse(values));
  if (!current) {
    await tx.query('insert into dispatch.settings (org_id, settings) values ((select core.current_org_id()), $1::jsonb)', [json]);
  } else {
    if (version === undefined) return { ok: false, reason: 'version_required' };
    if (version !== current.version) return { ok: false, reason: 'version_conflict', currentVersion: current.version };
    await tx.query('update dispatch.settings set settings = $1::jsonb', [json]);
  }
  const settings = await getDispatchSettings(tx);
  await emit(tx, 'dispatch.settings_updated', { type: 'dispatch_settings', id: (await organizationProfile(tx))?.id ?? '' }, { autoPlan: settings.autoPlan, autoAssign: settings.autoAssign, version: settings.version });
  return { ok: true, settings };
}

// Building a plan -------------------------------------------------------------

type ShiftRow = {
  id: string; user_id: string; van_id: string | null; planned_start: Date; planned_end: Date;
  capabilities: { maxRimIn?: number } | null; home_lat: number | null; home_lng: number | null;
};

export async function dayRange(tx: Tx, date: string): Promise<{ timeZone: string; from: number; to: number }> {
  const org = await organizationProfile(tx);
  const timeZone = org?.timeZone ?? 'UTC';
  return { timeZone, from: localMidnight(date, timeZone), to: localMidnight(nextDay(date), timeZone) };
}

export interface BuildPlanOptions {
  date: string;
  trigger: 'manual' | 'scheduled';
  builtBy: string | null;
  /** Defaults to the organization's autoAssign setting. */
  assign?: boolean | undefined;
}

/**
 * Builds a day's routes with the dispatch engine and makes them the current plan. Jobs already assigned
 * stay with their technician; the rest are placed where they add the least driving. One build at a
 * time per day; a new build supersedes the last.
 */
export async function buildPlan(tx: Tx, options: BuildPlanOptions): Promise<string> {
  await lockFor(tx, 'dispatch-plan', options.date);
  const settings = await getDispatchSettings(tx);
  const { from, to } = await dayRange(tx, options.date);

  const shifts = (await tx.query<ShiftRow>(
    `select s.id, s.user_id, s.van_id, s.planned_start, s.planned_end, v.capabilities,
            extensions.st_y(v.home_point::extensions.geometry) as home_lat, extensions.st_x(v.home_point::extensions.geometry) as home_lng
       from dispatch.shifts s left join dispatch.vans v on v.id = s.van_id
      where s.cancelled_at is null and s.planned_start < $2::timestamptz and s.planned_end > $1::timestamptz
        and (v.id is null or v.status = 'active')
      order by s.planned_start, s.id`,
    [iso(from), iso(to)],
  )).rows;
  const jobs = await jobsForPlanning(tx, { from: iso(from), to: iso(to) });
  const facts = await planningFacts(tx, { locationIds: jobs.map((j) => j.locationId), vehicleIds: jobs.map((j) => j.vehicleId) });

  const planShifts: PlanShift[] = shifts.map((s) => ({
    shiftId: s.id,
    userId: s.user_id,
    vanId: s.van_id,
    start: s.planned_start.getTime(),
    end: s.planned_end.getTime(),
    home: s.home_lat === null || s.home_lng === null ? null : { lat: s.home_lat, lng: s.home_lng },
    maxRimIn: s.capabilities?.maxRimIn,
  }));
  const noLocation: Array<{ jobId: string; reason: 'no_location' }> = [];
  const planJobs: PlanJob[] = [];
  for (const j of jobs) {
    const point = facts.locations.get(j.locationId);
    if (!point) {
      noLocation.push({ jobId: j.id, reason: 'no_location' });
      continue;
    }
    const vehicle = facts.vehicles.get(j.vehicleId);
    planJobs.push({
      jobId: j.id,
      windowStart: Date.parse(j.windowStart),
      windowEnd: Date.parse(j.windowEnd),
      location: { lat: point.lat, lng: point.lng },
      rimIn: largestRim(vehicle?.frontTireSize, vehicle?.rearTireSize),
      tireCount: Math.max(1, j.tireCount),
      // Only a job a dispatcher has actually given to someone stays with them.
      assignedUserId: j.status === 'assigned' ? j.assignedUserId : null,
    });
  }
  const plan = planDay(planShifts, planJobs, settings);
  const unplaced = [...plan.unplaced, ...noLocation].sort((a, b) => a.jobId.localeCompare(b.jobId));

  await tx.query("update dispatch.plans set status = 'superseded' where service_date = $1 and status = 'current'", [options.date]);
  const number = ((await tx.query<{ n: number }>('select coalesce(max(number), 0)::int as n from dispatch.plans where service_date = $1', [options.date])).rows[0]?.n ?? 0) + 1;
  const planId = (await tx.query<{ id: string }>(
    `insert into dispatch.plans (org_id, service_date, number, engine_version, trigger, built_by, unplaced)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6::jsonb) returning id`,
    [options.date, number, plan.engineVersion, options.trigger, options.builtBy, JSON.stringify(unplaced)],
  )).rows[0]?.id as string;

  const shiftById = new Map(planShifts.map((s) => [s.shiftId, s]));
  const statusById = new Map(jobs.map((j) => [j.id, j]));
  const assign = options.assign ?? settings.autoAssign;
  let assigned = 0;
  let stopCount = 0;
  for (const route of plan.routes) {
    const shift = shiftById.get(route.shiftId) as PlanShift;
    const routeId = (await tx.query<{ id: string }>(
      `insert into dispatch.routes (org_id, van_id, service_date, plan_version, status, engine_version, plan_id, shift_id, user_id, drive_minutes)
       values ((select core.current_org_id()), $1, $2, $3, 'planned', $4, $5, $6, $7, $8) returning id`,
      [shift.vanId, options.date, number, plan.engineVersion, planId, shift.shiftId, shift.userId, route.driveMinutes],
    )).rows[0]?.id;
    for (const [i, stop] of route.stops.entries()) {
      stopCount += 1;
      await tx.query(
        `insert into dispatch.route_stops (org_id, route_id, job_id, sequence, planned_eta, depart_at, late)
         values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6)`,
        [routeId, stop.jobId, i + 1, iso(stop.arriveAt), iso(stop.departAt), stop.late],
      );
      const job = statusById.get(stop.jobId);
      if (assign && job && job.status !== 'tires_ordered' && !(job.status === 'assigned' && job.assignedUserId === shift.userId)) {
        const r = await assignFromPlan(tx, stop.jobId, shift.userId, shift.vanId);
        if (r.ok) assigned += 1;
      }
    }
  }
  await tx.query('update dispatch.plans set assigned_count = $2 where id = $1', [planId, assigned]);
  await emit(tx, 'dispatch.plan_built', { type: 'dispatch_plan', id: planId }, {
    planId, serviceDate: options.date, number, trigger: options.trigger, routes: plan.routes.length, stops: stopCount, unplaced: unplaced.length, assigned,
  });
  return planId;
}

/**
 * When tires arrive for a job the current plan has routed, give it to that route's technician (if the
 * organization assigns from plans and the route's shift still stands). Returns whether it was assigned.
 */
export async function assignPlannedJob(tx: Tx, jobId: string): Promise<boolean> {
  const settings = await getDispatchSettings(tx);
  if (!settings.autoAssign) return false;
  const { rows } = await tx.query<{ user_id: string | null; van_id: string | null }>(
    `select r.user_id, r.van_id from dispatch.route_stops st
       join dispatch.routes r on r.id = st.route_id
       join dispatch.plans p on p.id = r.plan_id and p.status = 'current'
       join dispatch.shifts s on s.id = r.shift_id and s.cancelled_at is null
      where st.job_id = $1
      order by p.service_date desc limit 1`,
    [jobId],
  );
  const route = rows[0];
  if (!route?.user_id) return false;
  return (await assignFromPlan(tx, jobId, route.user_id, route.van_id)).ok;
}

// Scheduled planning --------------------------------------------------------------

/** Organizations with shifts in the next two days (the workers' system role sees only this). */
export async function orgsWithUpcomingShifts(tx: Tx, limit = 500): Promise<string[]> {
  const { rows } = await tx.query<{ org_id: string }>(
    "select distinct org_id from dispatch.shifts where cancelled_at is null and planned_start between now() and now() + interval '2 days' limit $1",
    [limit],
  );
  return rows.map((r) => r.org_id);
}

/**
 * Builds tomorrow's routes for this organization if it plans automatically, its planning time has
 * passed today, and tomorrow has no plan yet. Returns the plan id, or null when nothing was due.
 */
export async function planTomorrowIfDue(tx: Tx): Promise<string | null> {
  const settings = await getDispatchSettings(tx);
  if (!settings.autoPlan) return null;
  const org = await organizationProfile(tx);
  if (!org) return null;
  const now = (await tx.query<{ now: Date }>('select now() as now')).rows[0]?.now.getTime() ?? 0;
  const today = localDay(now, org.timeZone);
  const [hh, mm] = settings.planAt.split(':').map(Number) as [number, number];
  if (now < localTime(today, hh * 60 + mm, org.timeZone)) return null;
  const tomorrow = nextDay(today);
  const exists = await tx.query('select 1 from dispatch.plans where service_date = $1 limit 1', [tomorrow]);
  if (exists.rows[0]) return null;
  return buildPlan(tx, { date: tomorrow, trigger: 'scheduled', builtBy: null });
}

// The board ---------------------------------------------------------------------

/** One day on one screen: the current plan's routes with each job's live status, and what is not placed. */
export async function boardFor(tx: Tx, date: string): Promise<Board> {
  const { timeZone, from, to } = await dayRange(tx, date);
  const plan = (await tx.query<{ id: string; number: number; created_at: Date; engine_version: string; trigger: 'manual' | 'scheduled'; assigned_count: number; unplaced: Array<{ jobId: string; reason: Board['unplaced'][number]['reason'] }> }>(
    "select id, number, created_at, engine_version, trigger, assigned_count, unplaced from dispatch.plans where service_date = $1 and status = 'current'",
    [date],
  )).rows[0];
  const dayJobs = await jobsOnDay(tx, { from: iso(from), to: iso(to) });
  const jobById = new Map(dayJobs.map((j) => [j.id, j]));
  const exceptions = await openExceptionCodes(tx, dayJobs.map((j) => j.id));

  const routes: Board['routes'] = [];
  const routed = new Set<string>();
  if (plan) {
    const routeRows = (await tx.query<{ id: string; shift_id: string; user_id: string; display_name: string; van_id: string | null; van_name: string | null; planned_start: Date; planned_end: Date; drive_minutes: number }>(
      `select r.id, r.shift_id, r.user_id, u.display_name, r.van_id, v.name as van_name, s.planned_start, s.planned_end, r.drive_minutes
         from dispatch.routes r
         join dispatch.shifts s on s.id = r.shift_id
         join core.users u on u.id = r.user_id
         left join dispatch.vans v on v.id = r.van_id
        where r.plan_id = $1
        order by s.planned_start, u.display_name, r.id`,
      [plan.id],
    )).rows;
    const stopRows = (await tx.query<{ route_id: string; job_id: string; sequence: number; planned_eta: Date; depart_at: Date; late: boolean }>(
      'select st.route_id, st.job_id, st.sequence, st.planned_eta, st.depart_at, st.late from dispatch.route_stops st join dispatch.routes r on r.id = st.route_id where r.plan_id = $1 order by st.route_id, st.sequence',
      [plan.id],
    )).rows;
    // Places come from booking: the point and the city are shown, never the street address.
    const facts = await planningFacts(tx, { locationIds: [...new Set(dayJobs.map((j) => j.locationId))], vehicleIds: [] });
    for (const r of routeRows) {
      routes.push({
        routeId: r.id,
        shiftId: r.shift_id,
        technician: { userId: r.user_id, name: r.display_name },
        van: r.van_id ? { id: r.van_id, name: r.van_name ?? '' } : null,
        shift: { start: iso(r.planned_start), end: iso(r.planned_end) },
        driveMinutes: r.drive_minutes,
        stops: stopRows
          .filter((s) => s.route_id === r.id)
          .flatMap((s) => {
            const job = jobById.get(s.job_id);
            if (!job) return []; // cancelled or moved to another day since the plan was built
            routed.add(s.job_id);
            const place = facts.locations.get(job.locationId);
            return [{
              jobId: s.job_id,
              sequence: s.sequence,
              eta: iso(s.planned_eta),
              departAt: iso(s.depart_at),
              late: s.late,
              window: { start: job.windowStart, end: job.windowEnd },
              status: job.status,
              assignedUserId: job.assignedUserId,
              city: place?.city ?? '',
              point: place ? { lat: place.lat, lng: place.lng } : null,
              waitingForTires: job.status === 'tires_ordered',
              exceptions: exceptions.get(s.job_id) ?? [],
            }];
          }),
      });
    }
  }
  const unplacedIds = new Set((plan?.unplaced ?? []).map((u) => u.jobId));
  return {
    date,
    timeZone,
    plan: plan ? { id: plan.id, number: plan.number, builtAt: iso(plan.created_at), engineVersion: plan.engine_version, trigger: plan.trigger, assignedCount: plan.assigned_count } : null,
    routes,
    unplaced: (plan?.unplaced ?? []).flatMap((u) => {
      const job = jobById.get(u.jobId);
      return job ? [{ jobId: u.jobId, reason: u.reason, window: { start: job.windowStart, end: job.windowEnd }, status: job.status }] : [];
    }),
    notPlanned: dayJobs
      .filter((j) => !routed.has(j.id) && !unplacedIds.has(j.id))
      .map((j) => ({ jobId: j.id, window: { start: j.windowStart, end: j.windowEnd }, status: j.status })),
  };
}
