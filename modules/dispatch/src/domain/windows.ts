import { vanHandles } from './fit';

/*
 * Arrival windows for online booking. Pure: every time is an epoch millisecond passed in, and time
 * zones are resolved with Intl, so the same inputs always give the same windows.
 */

export interface Span {
  start: number;
  end: number;
}

const MINUTE = 60_000;

/** The UTC offset of a time zone at an instant, in milliseconds (positive east of Greenwich). */
export function zoneOffset(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant a local wall-clock time occurs: `minutes` after local midnight on `day` in `timeZone`. */
export function localTime(day: string, minutes: number, timeZone: string): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d) + minutes * MINUTE;
  // Two passes settle times near a daylight-saving change.
  const first = wall - zoneOffset(wall, timeZone);
  return wall - zoneOffset(first, timeZone);
}

/** The instant a local calendar day begins in a time zone ('2027-03-14' → its local midnight). */
export function localMidnight(day: string, timeZone: string): number {
  return localTime(day, 0, timeZone);
}

/** The local calendar day ('YYYY-MM-DD') an instant falls on in a time zone. */
export function localDay(instant: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

/** The day after a local calendar day. */
export function nextDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return t.toISOString().slice(0, 10);
}

/**
 * The grid of windows for some local days: each day split from local midnight into windows of
 * `windowMinutes` of local clock time, so 8–10 stays 8–10 all year. A window that a daylight-saving
 * change shortens or stretches is left out rather than offered at the wrong length.
 */
export function windowGrid(firstDay: string, days: number, windowMinutes: number, timeZone: string): Span[] {
  const out: Span[] = [];
  let day = firstDay;
  for (let i = 0; i < days; i += 1) {
    for (let k = 0; (k + 1) * windowMinutes <= 1440; k += 1) {
      const start = localTime(day, k * windowMinutes, timeZone);
      const end = localTime(day, (k + 1) * windowMinutes, timeZone);
      if (end - start === windowMinutes * MINUTE) out.push({ start, end });
    }
    day = nextDay(day);
  }
  return out;
}

/** Whether a window is exactly one window of the grid. */
export function onGrid(window: Span, windowMinutes: number, timeZone: string): boolean {
  if (window.end - window.start !== windowMinutes * MINUTE) return false;
  return windowGrid(localDay(window.start, timeZone), 1, windowMinutes, timeZone).some((w) => w.start === window.start);
}

export interface Shift extends Span {
  userId: string;
  /** The largest wheel the shift's van handles; undefined when the van has no limit or there is no van. */
  maxRimIn?: number | undefined;
}

export interface CapacityInput {
  windows: Span[];
  shifts: Shift[];
  /** Work already in the calendar: jobs not yet done and live holds. */
  load: Span[];
  jobsPerWindow: number;
  /** The wheel size the booking needs, when known. */
  rim: number | null;
}

/**
 * Room left in each window: technicians whose shift covers the whole window (in a van that handles
 * the wheel), times jobs per window, less every job or hold that overlaps it. Conservative on
 * purpose: work overlapping a window counts in full, and all work counts against capable vans.
 */
export function remainingCapacity(input: CapacityInput): Array<Span & { remaining: number }> {
  return input.windows.map((w) => {
    const technicians = new Set(
      input.shifts
        .filter((s) => s.start <= w.start && s.end >= w.end && vanHandles(s.maxRimIn === undefined ? null : { maxRimIn: s.maxRimIn }, input.rim))
        .map((s) => s.userId),
    );
    const used = input.load.filter((l) => l.start < w.end && l.end > w.start).length;
    return { ...w, remaining: technicians.size * input.jobsPerWindow - used };
  });
}
