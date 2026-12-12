import { describe, expect, it } from 'vitest';
import { localDay, localMidnight, onGrid, remainingCapacity, windowGrid, zoneOffset } from '../src/domain/windows';

const NY = 'America/New_York';
const iso = (t: number) => new Date(t).toISOString();

describe('time zones', () => {
  it('finds local midnight and the offset on ordinary and daylight-saving days', () => {
    expect(iso(localMidnight('2027-01-15', NY))).toBe('2027-01-15T05:00:00.000Z');
    expect(iso(localMidnight('2027-07-15', NY))).toBe('2027-07-15T04:00:00.000Z');
    expect(iso(localMidnight('2027-03-14', NY))).toBe('2027-03-14T05:00:00.000Z');
    expect(iso(localMidnight('2027-11-07', NY))).toBe('2027-11-07T04:00:00.000Z');
    expect(zoneOffset(Date.parse('2027-07-15T12:00:00Z'), NY)).toBe(-4 * 3_600_000);
    expect(localDay(Date.parse('2027-07-16T03:30:00Z'), NY)).toBe('2027-07-15');
  });
});

describe('window grid', () => {
  it('splits each local day into windows of local clock time', () => {
    const day = windowGrid('2027-01-15', 1, 120, NY);
    expect(day).toHaveLength(12);
    expect(iso(day[4]?.start ?? 0)).toBe('2027-01-15T13:00:00.000Z'); // 8:00 local
    expect(windowGrid('2027-01-15', 3, 180, NY)).toHaveLength(24);
  });

  it('keeps 8–10 at 8–10 across daylight saving and drops windows the change distorts', () => {
    const spring = windowGrid('2027-03-14', 1, 120, NY);
    expect(spring).toHaveLength(11); // 2:00 never happens, so the 2–4 window is left out
    expect(spring.map((w) => iso(w.start))).toContain('2027-03-14T12:00:00.000Z'); // 8:00 EDT
    const fall = windowGrid('2027-11-07', 1, 120, NY);
    expect(fall).toHaveLength(11); // 0–2 lasts three hours that night
    expect(fall.map((w) => iso(w.start))).toContain('2027-11-07T13:00:00.000Z'); // 8:00 EST
  });

  it('recognizes windows on the grid and refuses others', () => {
    const start = Date.parse('2027-01-15T13:00:00Z');
    expect(onGrid({ start, end: start + 7_200_000 }, 120, NY)).toBe(true);
    expect(onGrid({ start: start + 1_800_000, end: start + 9_000_000 }, 120, NY)).toBe(false);
    expect(onGrid({ start, end: start + 3_600_000 }, 120, NY)).toBe(false);
  });
});

describe('remaining capacity', () => {
  const w = (h: number) => ({ start: Date.parse('2027-01-15T00:00:00Z') + h * 3_600_000, end: Date.parse('2027-01-15T00:00:00Z') + (h + 2) * 3_600_000 });
  const shift = (userId: string, from: number, to: number, maxRimIn?: number) => ({ userId, start: w(from).start, end: w(to - 2).end, maxRimIn });

  it('counts technicians whose shift covers the whole window, times jobs per window, less overlapping work', () => {
    const out = remainingCapacity({
      windows: [w(8), w(10), w(16)],
      shifts: [shift('a', 8, 16), shift('b', 9, 17)],
      load: [w(10), { start: w(11).start, end: w(13).end }],
      jobsPerWindow: 2,
      rim: null,
    });
    // 8–10: only a covers it (2). 10–12: a and b (4) less two overlapping jobs. 16–18: nobody covers it.
    expect(out.map((x) => x.remaining)).toEqual([2, 2, 0]);
  });

  it('only counts vans that handle the wheel', () => {
    const out = remainingCapacity({ windows: [w(8)], shifts: [shift('a', 8, 12, 18), shift('b', 8, 12)], load: [], jobsPerWindow: 1, rim: 20 });
    expect(out[0]?.remaining).toBe(1);
  });
});
