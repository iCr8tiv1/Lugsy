import type { z } from 'zod';
import type { PingBatch, TechDay } from '@lugsy/contracts';
import { cellsFor, planningFacts } from '@lugsy/booking';
import type { Principal, Tx } from '@lugsy/core';
import { checklistProgress, jobsOnDay, jobSupplyFacts } from '@lugsy/jobs';
import { dayRange } from './planning';

/*
 * The technician's side of dispatch: the day's route as their phone shows it, and the GPS points the
 * phone sends. Points are kept only while the technician is clocked in on a shift with a van (the
 * trail in daily partitions, the newest point per van in van_positions); old partitions are dropped
 * by the workers on a retention schedule, so location history is not held longer than needed.
 */

const iso = (t: number | Date) => new Date(t).toISOString();

/** Points this far ahead of the server's clock or this far behind it are dropped. */
const MAX_AHEAD_MS = 5 * 60_000;
const MAX_BEHIND_MS = 7 * 24 * 3_600_000;
/** Points less accurate than this (metres) are dropped: a fix that rough misleads more than it helps. */
const MAX_ACCURACY_M = 200;

type ShiftWindow = { id: string; van_id: string | null; clock_in_at: Date; clock_out_at: Date | null };

export type PingOutcome = { accepted: number; duplicates: number; ignored: number };

/**
 * Stores a batch of the caller's GPS points. A point is kept when it falls inside one of the caller's
 * clocked-in periods on a shift with a van; repeats of stored points are skipped, so resending a batch
 * after a lost response is safe. The van's latest position moves only forward in time.
 */
export async function recordPings(tx: Tx, principal: Principal, batch: z.output<typeof PingBatch>, now: number): Promise<PingOutcome> {
  const times = batch.points.map((p) => Date.parse(p.at));
  const earliest = Math.min(...times);
  const latest = Math.max(...times);
  const { rows: shifts } = await tx.query<ShiftWindow>(
    `select id, van_id, clock_in_at, clock_out_at from dispatch.shifts
      where user_id = $1 and cancelled_at is null and clock_in_at is not null
        and clock_in_at <= $3 and (clock_out_at is null or clock_out_at >= $2)`,
    [principal.userId, iso(earliest), iso(latest)],
  );

  const kept: Array<{ vanId: string; shiftId: string; at: string; lat: number; lng: number; h3: string; speed: number | null; heading: number | null; accuracy: number | null }> = [];
  let ignored = 0;
  batch.points.forEach((p, i) => {
    const t = times[i]!;
    const shift = shifts.find((s) => s.van_id && s.clock_in_at.getTime() <= t && (s.clock_out_at === null ? t <= now + MAX_AHEAD_MS : t <= s.clock_out_at.getTime()));
    const tooRough = p.accuracyM !== undefined && p.accuracyM > MAX_ACCURACY_M;
    if (!shift || tooRough || t > now + MAX_AHEAD_MS || t < now - MAX_BEHIND_MS) {
      ignored += 1;
      return;
    }
    kept.push({
      vanId: shift.van_id!,
      shiftId: shift.id,
      at: iso(t),
      lat: p.lat,
      lng: p.lng,
      h3: cellsFor(p.lat, p.lng).h3r9,
      speed: p.speedMps ?? null,
      heading: p.headingDeg ?? null,
      accuracy: p.accuracyM ?? null,
    });
  });
  if (kept.length === 0) return { accepted: 0, duplicates: 0, ignored };

  const { rows: stored } = await tx.query<{ van_id: string; at: Date }>(
    `insert into dispatch.van_pings (org_id, van_id, at, point, h3_r9, speed_mps, heading_deg, accuracy_m)
     select core.current_org_id(), v, t, extensions.st_setsrid(extensions.st_makepoint(lng, lat), 4326)::extensions.geography, h, s, hd, a
       from unnest($1::uuid[], $2::timestamptz[], $3::float8[], $4::float8[], $5::text[], $6::real[], $7::real[], $8::real[])
            as x(v, t, lat, lng, h, s, hd, a)
     on conflict (van_id, at) do nothing
     returning van_id, at`,
    [
      kept.map((k) => k.vanId),
      kept.map((k) => k.at),
      kept.map((k) => k.lat),
      kept.map((k) => k.lng),
      kept.map((k) => k.h3),
      kept.map((k) => k.speed),
      kept.map((k) => k.heading),
      kept.map((k) => k.accuracy),
    ],
  );

  // The newest kept point per van becomes its position, unless a newer one is already there.
  const newest = new Map<string, (typeof kept)[number]>();
  for (const k of kept) if (!newest.has(k.vanId) || Date.parse(newest.get(k.vanId)!.at) < Date.parse(k.at)) newest.set(k.vanId, k);
  for (const k of newest.values()) {
    await tx.query(
      `insert into dispatch.van_positions (org_id, van_id, shift_id, at, point, h3_r9, speed_mps, heading_deg, accuracy_m)
       values (core.current_org_id(), $1, $2, $3, extensions.st_setsrid(extensions.st_makepoint($5, $4), 4326)::extensions.geography, $6, $7, $8, $9)
       on conflict (org_id, van_id) do update
         set shift_id = excluded.shift_id, at = excluded.at, point = excluded.point, h3_r9 = excluded.h3_r9,
             speed_mps = excluded.speed_mps, heading_deg = excluded.heading_deg, accuracy_m = excluded.accuracy_m
         where dispatch.van_positions.at < excluded.at`,
      [k.vanId, k.shiftId, k.at, k.lat, k.lng, k.h3, k.speed, k.heading, k.accuracy],
    );
  }
  return { accepted: stored.length, duplicates: kept.length - stored.length, ignored };
}

/**
 * The caller's day: their shift and van, the current plan's stops for them in order (town and map point
 * only, as on the board), each stop's tires and checklist progress, and any of their jobs that day the
 * route does not include.
 */
export async function techDay(tx: Tx, principal: Principal, date: string): Promise<TechDay> {
  const { timeZone, from, to } = await dayRange(tx, date);
  const shift = (
    await tx.query<{ id: string; planned_start: Date; planned_end: Date; clock_in_at: Date | null; clock_out_at: Date | null; version: number; van_id: string | null; van_name: string | null }>(
      `select s.id, s.planned_start, s.planned_end, s.clock_in_at, s.clock_out_at, s.version, s.van_id, v.name as van_name
         from dispatch.shifts s left join dispatch.vans v on v.id = s.van_id
        where s.user_id = $1 and s.cancelled_at is null and s.planned_start >= $2 and s.planned_start < $3
        order by s.planned_start, s.id limit 1`,
      [principal.userId, iso(from), iso(to)],
    )
  ).rows[0];

  const mine = (await jobsOnDay(tx, { from: iso(from), to: iso(to) })).filter((j) => j.assignedUserId === principal.userId);
  const jobById = new Map(mine.map((j) => [j.id, j]));
  const stopRows = (
    await tx.query<{ job_id: string; sequence: number; planned_eta: Date; depart_at: Date; late: boolean }>(
      `select st.job_id, st.sequence, st.planned_eta, st.depart_at, st.late
         from dispatch.route_stops st
         join dispatch.routes r on r.id = st.route_id
         join dispatch.plans p on p.id = r.plan_id
        where p.service_date = $1 and p.status = 'current' and r.user_id = $2
        order by st.sequence`,
      [date, principal.userId],
    )
  ).rows.filter((s) => jobById.has(s.job_id)); // a job reassigned or moved since the plan is not this technician's stop

  const facts = await planningFacts(tx, { locationIds: [...new Set(mine.map((j) => j.locationId))], vehicleIds: [] });
  const progress = await checklistProgress(tx, stopRows.map((s) => s.job_id));
  const stops: TechDay['stops'] = [];
  for (const s of stopRows) {
    const job = jobById.get(s.job_id)!;
    const place = facts.locations.get(job.locationId);
    const supply = await jobSupplyFacts(tx, s.job_id);
    stops.push({
      jobId: s.job_id,
      sequence: s.sequence,
      status: job.status,
      window: { start: job.windowStart, end: job.windowEnd },
      eta: iso(s.planned_eta),
      departAt: iso(s.depart_at),
      late: s.late,
      city: place?.city ?? '',
      point: place ? { lat: place.lat, lng: place.lng } : null,
      tires: (supply?.tireLines ?? []).map((t) => ({ description: t.description, quantity: t.quantity })),
      checklist: progress.get(s.job_id) ?? { required: 0, done: 0 },
    });
  }
  const routed = new Set(stopRows.map((s) => s.job_id));
  return {
    date,
    timeZone,
    shift: shift
      ? { id: shift.id, start: iso(shift.planned_start), end: iso(shift.planned_end), clockInAt: shift.clock_in_at ? iso(shift.clock_in_at) : null, clockOutAt: shift.clock_out_at ? iso(shift.clock_out_at) : null, version: shift.version }
      : null,
    van: shift?.van_id ? { id: shift.van_id, name: shift.van_name ?? '' } : null,
    stops,
    otherJobs: mine.filter((j) => !routed.has(j.id)).map((j) => ({ jobId: j.id, status: j.status, window: { start: j.windowStart, end: j.windowEnd } })),
  };
}

/** Creates the coming days' ping partitions and drops those past retention (workers, system role). */
export async function maintainPingPartitions(tx: Tx, o: { daysAhead: number; keepDays: number }): Promise<{ created: number; dropped: number; purged: number }> {
  const { rows } = await tx.query<{ created: number; dropped: number; purged: number }>('select * from dispatch.maintain_ping_partitions($1, $2)', [o.daysAhead, o.keepDays]);
  return rows[0] ?? { created: 0, dropped: 0, purged: 0 };
}
