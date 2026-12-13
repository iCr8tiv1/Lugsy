/**
 * Dispatch engine v1: builds a day's routes. Pure and deterministic: every time is an epoch
 * millisecond passed in, travel is estimated from distance with the organization's own speeds, and
 * ties break on ids, so the same inputs always give the same plan.
 *
 * - Jobs already assigned stay with their technician (a dispatcher decided); the engine orders them.
 * - Other jobs are inserted one at a time, earliest window first, where they add the least driving,
 *   into a route whose shift covers the work and whose van handles the wheel size.
 * - A stop's arrival must fall inside the job's window, and every route must end inside its shift.
 *   A job that fits nowhere is returned as unplaced, with the reason.
 */
export const ENGINE_VERSION = 'dispatch-engine@1.0.0';

const MINUTE = 60_000;

export interface Point {
  lat: number;
  lng: number;
}

export interface PlanSettings {
  /** Average driving speed, km/h. */
  averageSpeedKmh: number;
  /** Roads are longer than straight lines: distance × this factor. */
  roadFactor: number;
  /** Minutes on site for any job, plus this many per tire. */
  serviceMinutesBase: number;
  serviceMinutesPerTire: number;
  /** Slack added to every drive, minutes. */
  bufferMinutes: number;
}

export interface PlanShift {
  shiftId: string;
  userId: string;
  vanId: string | null;
  start: number;
  end: number;
  /** Where the day starts and ends (the van's home). Without one, the day starts at the first stop. */
  home: Point | null;
  /** The largest wheel the van handles; undefined when it has no limit. */
  maxRimIn?: number | undefined;
}

export interface PlanJob {
  jobId: string;
  windowStart: number;
  windowEnd: number;
  location: Point;
  rimIn: number | null;
  tireCount: number;
  /** Set when a dispatcher has already given the job to a technician: it stays with them. */
  assignedUserId: string | null;
}

export interface PlannedStop {
  jobId: string;
  arriveAt: number;
  departAt: number;
  /** Only for jobs kept with their assigned technician: true when even the best order misses the window. */
  late: boolean;
}

export interface PlannedRoute {
  shiftId: string;
  stops: PlannedStop[];
  driveMinutes: number;
}

export type UnplacedReason = 'no_shift' | 'van_cannot_handle' | 'no_room';

export interface Plan {
  engineVersion: string;
  routes: PlannedRoute[];
  unplaced: Array<{ jobId: string; reason: UnplacedReason }>;
}

/** Great-circle distance in km. */
export function distanceKm(a: Point, b: Point): number {
  const r = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Estimated drive between two points, in whole minutes (rounded up), buffer included. */
export function driveMinutes(a: Point, b: Point, s: PlanSettings): number {
  const km = distanceKm(a, b) * s.roadFactor;
  return Math.ceil((km / s.averageSpeedKmh) * 60) + s.bufferMinutes;
}

/**
 * Minutes until a van reaches a point, for the customer's tracking page: the same road distance and
 * speed as planning, without the planning buffer, never below 1 minute until it arrives.
 */
export function arrivalMinutes(from: Point, to: Point, s: Pick<PlanSettings, 'averageSpeedKmh' | 'roadFactor'>): number {
  const km = distanceKm(from, to) * s.roadFactor;
  if (km < 0.05) return 0;
  return Math.max(1, Math.ceil((km / s.averageSpeedKmh) * 60));
}

export const serviceMinutes = (job: Pick<PlanJob, 'tireCount'>, s: PlanSettings) => s.serviceMinutesBase + s.serviceMinutesPerTire * job.tireCount;

interface Simulation {
  stops: PlannedStop[];
  /** Minutes of driving, including the drive home. */
  drive: number;
  lateCount: number;
  /** When the day is over: last job done and back home. */
  endAt: number;
}

/** Walks a route in order: drive, wait for the window to open, work, move on, then drive home. */
function simulate(shift: PlanShift, jobs: readonly PlanJob[], s: PlanSettings): Simulation {
  const stops: PlannedStop[] = [];
  let clock = shift.start;
  let at: Point | null = shift.home;
  let drive = 0;
  let lateCount = 0;
  for (const job of jobs) {
    const travel = at ? driveMinutes(at, job.location, s) : 0;
    drive += travel;
    const arriveAt = Math.max(clock + travel * MINUTE, job.windowStart);
    const late = arriveAt > job.windowEnd;
    if (late) lateCount += 1;
    const departAt = arriveAt + serviceMinutes(job, s) * MINUTE;
    stops.push({ jobId: job.jobId, arriveAt, departAt, late });
    clock = departAt;
    at = job.location;
  }
  const back = at && shift.home && jobs.length > 0 ? driveMinutes(at, shift.home, s) : 0;
  return { stops, drive: drive + back, lateCount, endAt: clock + back * MINUTE };
}

const fits = (shift: PlanShift, job: PlanJob) => job.rimIn === null || shift.maxRimIn === undefined || job.rimIn <= shift.maxRimIn;
const covers = (shift: PlanShift, job: PlanJob) => shift.start <= job.windowEnd && shift.end >= job.windowStart;
const byWindowThenId = (a: PlanJob, b: PlanJob) => a.windowStart - b.windowStart || a.windowEnd - b.windowEnd || a.jobId.localeCompare(b.jobId);

export function planDay(shifts: readonly PlanShift[], jobs: readonly PlanJob[], settings: PlanSettings): Plan {
  const ordered = [...shifts].sort((a, b) => a.start - b.start || a.shiftId.localeCompare(b.shiftId));
  const sequences = new Map<string, PlanJob[]>(ordered.map((sh) => [sh.shiftId, []]));
  const unplaced: Plan['unplaced'] = [];

  // 1. Assigned jobs stay with their technician, in window order. If the technician has no shift that
  //    day, the job is unplaced (the dispatcher sees it and decides).
  for (const job of [...jobs].filter((j) => j.assignedUserId).sort(byWindowThenId)) {
    const shift = ordered.find((sh) => sh.userId === job.assignedUserId && covers(sh, job));
    if (shift) sequences.get(shift.shiftId)?.push(job);
    else unplaced.push({ jobId: job.jobId, reason: 'no_shift' });
  }

  // 2. Everything else: cheapest feasible insertion, earliest window first.
  for (const job of [...jobs].filter((j) => !j.assignedUserId).sort(byWindowThenId)) {
    const candidates = ordered.filter((sh) => covers(sh, job));
    if (candidates.length === 0) {
      unplaced.push({ jobId: job.jobId, reason: 'no_shift' });
      continue;
    }
    const capable = candidates.filter((sh) => fits(sh, job));
    if (capable.length === 0) {
      unplaced.push({ jobId: job.jobId, reason: 'van_cannot_handle' });
      continue;
    }
    let best: { shiftId: string; position: number; added: number; stops: number } | null = null;
    for (const sh of capable) {
      const seq = sequences.get(sh.shiftId) ?? [];
      const before = simulate(sh, seq, settings);
      for (let position = 0; position <= seq.length; position += 1) {
        const trial = simulate(sh, [...seq.slice(0, position), job, ...seq.slice(position)], settings);
        // The new job arrives inside its window, nobody already on the route becomes late, and the day
        // still ends inside the shift.
        if (trial.lateCount > before.lateCount || trial.stops.find((st) => st.jobId === job.jobId)?.late || trial.endAt > sh.end) continue;
        const added = trial.drive - before.drive;
        const better =
          !best ||
          added < best.added ||
          (added === best.added && seq.length < best.stops) ||
          (added === best.added && seq.length === best.stops && sh.shiftId < best.shiftId);
        if (better) best = { shiftId: sh.shiftId, position, added, stops: seq.length };
      }
    }
    if (!best) {
      unplaced.push({ jobId: job.jobId, reason: 'no_room' });
      continue;
    }
    const seq = sequences.get(best.shiftId) ?? [];
    seq.splice(best.position, 0, job);
  }

  const routes = ordered
    .map((sh) => {
      const sim = simulate(sh, sequences.get(sh.shiftId) ?? [], settings);
      return { shiftId: sh.shiftId, stops: sim.stops, driveMinutes: sim.drive };
    })
    .filter((r) => r.stops.length > 0);
  unplaced.sort((a, b) => a.jobId.localeCompare(b.jobId));
  return { engineVersion: ENGINE_VERSION, routes, unplaced };
}
