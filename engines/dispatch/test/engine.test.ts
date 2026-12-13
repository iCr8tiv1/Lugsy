import { describe, expect, it } from 'vitest';
import { arrivalMinutes, distanceKm, driveMinutes, planDay, serviceMinutes, type PlanJob, type PlanSettings, type PlanShift } from '../src/index';

const settings: PlanSettings = { averageSpeedKmh: 40, roadFactor: 1.3, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5 };
const H = 3_600_000;
const day = Date.parse('2027-03-02T13:00:00Z'); // 8:00 in Boston
const hub = { lat: 42.36, lng: -71.06 };
const shift = (id: string, from: number, to: number, extra: Partial<PlanShift> = {}): PlanShift => ({ shiftId: id, userId: `u-${id}`, vanId: `van-${id}`, start: day + from * H, end: day + to * H, home: hub, ...extra });
const job = (id: string, from: number, to: number, at: { lat: number; lng: number }, extra: Partial<PlanJob> = {}): PlanJob => ({
  jobId: id, windowStart: day + from * H, windowEnd: day + to * H, location: at, rimIn: 17, tireCount: 4, assignedUserId: null, ...extra,
});
// Places a few km apart around Boston.
const cambridge = { lat: 42.373, lng: -71.119 };
const somerville = { lat: 42.387, lng: -71.099 };
const quincy = { lat: 42.252, lng: -71.002 };
const newton = { lat: 42.337, lng: -71.209 };

describe('travel estimates', () => {
  it('measures distance and turns it into whole minutes with the road factor and buffer', () => {
    expect(distanceKm(hub, hub)).toBe(0);
    expect(Math.round(distanceKm(hub, quincy))).toBe(13);
    expect(driveMinutes(hub, hub, settings)).toBe(5);
    expect(driveMinutes(hub, quincy, settings)).toBe(Math.ceil(((distanceKm(hub, quincy) * 1.3) / 40) * 60) + 5);
    expect(serviceMinutes({ tireCount: 4 }, settings)).toBe(65);
  });
});

describe('arrival estimates', () => {
  const s = { averageSpeedKmh: 40, roadFactor: 1.35 };
  it('uses road distance and speed without the planning buffer, rounding up', () => {
    // About 10 km straight, 13.5 km of road at 40 km/h: 20.25 minutes.
    const from = { lat: 27.95, lng: -82.46 };
    const to = { lat: 27.95 + 10 / 111.195, lng: -82.46 };
    expect(arrivalMinutes(from, to, s)).toBe(21);
  });
  it('says at least a minute until the van is there, then 0', () => {
    const p = { lat: 27.95, lng: -82.46 };
    expect(arrivalMinutes(p, { lat: 27.9505, lng: -82.46 }, s)).toBe(1);
    expect(arrivalMinutes(p, p, s)).toBe(0);
  });
});

describe('planning a day', () => {
  it('puts every job on a route, arriving inside its window, and ends each day inside its shift', () => {
    const shifts = [shift('a', 0, 9), shift('b', 0, 9)];
    const jobs = [job('j1', 0, 2, cambridge), job('j2', 0, 2, quincy), job('j3', 2, 4, somerville), job('j4', 2, 4, newton), job('j5', 4, 6, cambridge)];
    const plan = planDay(shifts, jobs, settings);
    expect(plan.unplaced).toEqual([]);
    expect(plan.routes.flatMap((r) => r.stops.map((s) => s.jobId)).sort()).toEqual(['j1', 'j2', 'j3', 'j4', 'j5']);
    for (const r of plan.routes) {
      const sh = shifts.find((s) => s.shiftId === r.shiftId) as PlanShift;
      for (const s of r.stops) {
        const j = jobs.find((x) => x.jobId === s.jobId) as PlanJob;
        expect(s.arriveAt).toBeGreaterThanOrEqual(j.windowStart);
        expect(s.arriveAt).toBeLessThanOrEqual(j.windowEnd);
        expect(s.late).toBe(false);
      }
      expect((r.stops.at(-1)?.departAt ?? 0) <= sh.end).toBe(true);
      // Stops never overlap: each starts after the one before is done.
      r.stops.slice(1).forEach((s, i) => expect(s.arriveAt).toBeGreaterThanOrEqual(r.stops[i]?.departAt ?? 0));
    }
  });

  it('keeps assigned jobs with their technician, even when another route would be shorter', () => {
    const plan = planDay([shift('a', 0, 9, { userId: 'ua' }), shift('b', 0, 9, { userId: 'ub' })], [job('j1', 0, 2, quincy, { assignedUserId: 'ub' })], settings);
    expect(plan.routes).toEqual([expect.objectContaining({ shiftId: 'b', stops: [expect.objectContaining({ jobId: 'j1' })] })]);
  });

  it('says why a job fits nowhere: no shift, a van too small, or no room left', () => {
    const shifts = [shift('a', 0, 4, { maxRimIn: 18 })];
    const plan = planDay(shifts, [
      job('late', 6, 8, cambridge),
      job('big', 0, 2, cambridge, { rimIn: 22 }),
      job('first', 0, 2, cambridge),
      job('second', 0, 2, quincy),
      job('third', 0, 2, newton),
    ], settings);
    expect(plan.unplaced).toEqual([
      { jobId: 'big', reason: 'van_cannot_handle' },
      { jobId: 'late', reason: 'no_shift' },
      { jobId: 'third', reason: 'no_room' },
    ]);
    expect(plan.routes[0]?.stops.map((s) => s.jobId)).toEqual(['first', 'second']);
  });

  it('marks an assigned job late rather than dropping it, and adds nothing that would make it later', () => {
    const plan = planDay([shift('a', 0, 9, { userId: 'ua' })], [
      job('tight1', 0, 1, quincy, { assignedUserId: 'ua' }),
      job('tight2', 0, 1, newton, { assignedUserId: 'ua' }),
      job('new', 0, 1, cambridge),
    ], settings);
    const stops = plan.routes[0]?.stops ?? [];
    expect(stops.map((s) => [s.jobId, s.late])).toEqual([['tight1', false], ['tight2', true]]);
    expect(plan.unplaced).toEqual([{ jobId: 'new', reason: 'no_room' }]);
  });

  it('starts at the first stop when the van has no home, and is the same every time', () => {
    const noHome = [shift('a', 0, 9, { home: null })];
    const jobs = [job('j1', 0, 2, quincy), job('j2', 1, 3, cambridge)];
    const first = planDay(noHome, jobs, settings);
    expect(first.routes[0]?.stops[0]?.arriveAt).toBe(day);
    expect(planDay(noHome, [...jobs].reverse(), settings)).toEqual(first);
  });
});
