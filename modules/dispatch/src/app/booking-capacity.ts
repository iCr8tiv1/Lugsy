import { lockFor, type Tx } from '@lugsy/core';
import { jobsNeedingTime } from '@lugsy/jobs';
import { localDay, onGrid, remainingCapacity, windowGrid, type Span } from '../domain/windows';

/*
 * Capacity for online booking. Windows come from the organization's grid; room in a window comes from
 * technicians on shift, less jobs not yet done and holds still live. Holding and converting a hold take
 * one lock per organization, so two customers cannot both take the last place in a window.
 */

export interface WindowSettings {
  windowMinutes: number;
  jobsPerWindow: number;
  leadMinutes: number;
  horizonDays: number;
  holdMinutes: number;
  timeZone: string;
}

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();

async function dbNow(tx: Tx): Promise<number> {
  const { rows } = await tx.query<{ now: Date }>('select now() as now');
  return (rows[0]?.now ?? new Date(0)).getTime();
}

async function capacityFor(tx: Tx, windows: Span[], rim: number | null, jobsPerWindow: number): Promise<Array<Span & { remaining: number }>> {
  if (windows.length === 0) return [];
  const from = iso(Math.min(...windows.map((w) => w.start)));
  const to = iso(Math.max(...windows.map((w) => w.end)));
  const shifts = await tx.query<{ user_id: string; planned_start: Date; planned_end: Date; capabilities: { maxRimIn?: number } | null }>(
    `select s.user_id, s.planned_start, s.planned_end, v.capabilities
       from dispatch.shifts s left join dispatch.vans v on v.id = s.van_id
      where s.cancelled_at is null and tstzrange(s.planned_start, s.planned_end) && tstzrange($1::timestamptz, $2::timestamptz)`,
    [from, to],
  );
  const holds = await tx.query<{ window_start: Date; window_end: Date }>(
    `select window_start, window_end from dispatch.holds
      where released_at is null and expires_at > now() and tstzrange(window_start, window_end) && tstzrange($1::timestamptz, $2::timestamptz)`,
    [from, to],
  );
  const jobs = await jobsNeedingTime(tx, { from, to });
  return remainingCapacity({
    windows,
    shifts: shifts.rows.map((s) => ({ userId: s.user_id, start: s.planned_start.getTime(), end: s.planned_end.getTime(), maxRimIn: s.capabilities?.maxRimIn })),
    load: [
      ...holds.rows.map((h) => ({ start: h.window_start.getTime(), end: h.window_end.getTime() })),
      ...jobs.map((j) => ({ start: Date.parse(j.start), end: Date.parse(j.end) })),
    ],
    jobsPerWindow,
    rim,
  });
}

/** Whether a window may be offered now: on the grid, past the lead time, inside the horizon. */
function offerable(window: Span, settings: WindowSettings, now: number): boolean {
  return window.start >= now + settings.leadMinutes * 60_000 && window.start < now + settings.horizonDays * DAY && onGrid(window, settings.windowMinutes, settings.timeZone);
}

/** Windows with room left, from `firstDay` (the organization's local today by default) for `days` days. */
export async function bookableWindows(tx: Tx, settings: WindowSettings, query: { firstDay?: string | undefined; days: number; rim: number | null }): Promise<Array<{ start: string; end: string }>> {
  const now = await dbNow(tx);
  const firstDay = query.firstDay ?? localDay(now, settings.timeZone);
  const grid = windowGrid(firstDay, query.days, settings.windowMinutes, settings.timeZone).filter((w) => offerable(w, settings, now));
  const open = await capacityFor(tx, grid, query.rim, settings.jobsPerWindow);
  return open.filter((w) => w.remaining > 0).map((w) => ({ start: iso(w.start), end: iso(w.end) }));
}

export type HoldResult = { ok: true; holdId: string; expiresAt: string } | { ok: false; reason: 'not_offered' | 'window_full' };

/** Holds one place in a window for `holdMinutes`, if the window is offered and has room. */
export async function holdWindow(tx: Tx, settings: WindowSettings, window: { start: string; end: string }, rim: number | null): Promise<HoldResult> {
  await lockFor(tx, 'booking-capacity', 'all');
  const span = { start: Date.parse(window.start), end: Date.parse(window.end) };
  if (!offerable(span, settings, await dbNow(tx))) return { ok: false, reason: 'not_offered' };
  const [room] = await capacityFor(tx, [span], rim, settings.jobsPerWindow);
  if (!room || room.remaining <= 0) return { ok: false, reason: 'window_full' };
  const { rows } = await tx.query<{ id: string; expires_at: Date }>(
    `insert into dispatch.holds (org_id, window_start, window_end, rim_in, expires_at)
     values ((select core.current_org_id()), $1, $2, $3, now() + make_interval(mins => $4)) returning id, expires_at`,
    [iso(span.start), iso(span.end), rim, settings.holdMinutes],
  );
  const hold = rows[0];
  if (!hold) throw new Error('hold insert returned no row');
  return { ok: true, holdId: hold.id, expiresAt: hold.expires_at.toISOString() };
}

/** Gives a held place back. Safe to repeat. */
export async function releaseHold(tx: Tx, holdId: string): Promise<void> {
  await tx.query('update dispatch.holds set released_at = now() where id = $1 and released_at is null', [holdId]);
}

export type TakeHoldResult = { ok: true } | { ok: false; reason: 'not_found' | 'already_taken' | 'window_full' };

/**
 * Turns a hold into room for the job about to be created in the same transaction. A live hold always
 * succeeds. An expired one succeeds only if its window still has room, since others may have booked it.
 */
export async function takeHoldForJob(tx: Tx, settings: Pick<WindowSettings, 'jobsPerWindow'>, holdId: string): Promise<TakeHoldResult> {
  await lockFor(tx, 'booking-capacity', 'all');
  const { rows } = await tx.query<{ window_start: Date; window_end: Date; rim_in: string | null; released_at: Date | null; live: boolean }>(
    'select window_start, window_end, rim_in, released_at, expires_at > now() as live from dispatch.holds where id = $1 for update',
    [holdId],
  );
  const hold = rows[0];
  if (!hold) return { ok: false, reason: 'not_found' };
  if (hold.released_at) return { ok: false, reason: 'already_taken' };
  if (!hold.live) {
    const [room] = await capacityFor(tx, [{ start: hold.window_start.getTime(), end: hold.window_end.getTime() }], hold.rim_in === null ? null : Number(hold.rim_in), settings.jobsPerWindow);
    if (!room || room.remaining <= 0) return { ok: false, reason: 'window_full' };
  }
  await releaseHold(tx, holdId);
  return { ok: true };
}
