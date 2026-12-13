import { describe, expect, it } from 'vitest';
import { lateRisks, reorderNeeds, type RouteStop } from '../src/domain/rules';

const T = Date.parse('2026-03-05T13:00:00Z'); // 8:00 in New York
const min = (m: number) => T + m * 60_000;
const stop = (jobId: string, status: string, windowStart: number, windowEnd: number, arrive: number, depart: number): RouteStop => ({
  jobId, status, windowStartMs: min(windowStart), windowEndMs: min(windowEnd), plannedArrivalMs: min(arrive), plannedDepartMs: min(depart),
});

describe('late risk', () => {
  // Three two-hour windows; 20-minute drives, 60 minutes on site.
  const day = [stop('a', 'installed', 0, 120, 20, 80), stop('b', 'assigned', 120, 240, 120, 180), stop('c', 'assigned', 240, 360, 240, 300)];

  it('says nothing while the day runs to plan', () => {
    expect(lateRisks('t', day, min(90), new Map())).toEqual([]);
  });

  it('carries an overrun forward through the rest of the day', () => {
    // Still on site at the first job at 11:30 (planned to leave at 9:20): leaves 11:35, at b by 11:55...
    const behind = [stop('a', 'on_site', 0, 120, 20, 80), day[1]!, day[2]!];
    const risks = lateRisks('t', behind, min(210), new Map());
    // a frees at 215; b at 215+40 drive = 255 (window ends 240: 15 late); then c at 255+60+60 = 375 (15 late).
    expect(risks.map((r) => [r.jobId, r.minutesLate, r.basis])).toEqual([['b', 15, 'projected'], ['c', 15, 'projected']]);
  });

  it('uses the van’s live arrival for a job on the way, and allows the grace', () => {
    const onTheWay = [stop('a', 'installed', 0, 120, 20, 80), stop('b', 'en_route', 120, 240, 120, 180)];
    expect(lateRisks('t', onTheWay, min(200), new Map([['b', min(248)]]))).toEqual([]); // 8 minutes over: within grace
    expect(lateRisks('t', onTheWay, min(200), new Map([['b', min(265)]]))).toMatchObject([{ jobId: 'b', minutesLate: 25, basis: 'live' }]);
  });

  it('waits for a window to open rather than counting an early arrival', () => {
    // Free early, but c cannot start before its window: no knock-on lateness.
    const early = [stop('b', 'installed', 120, 240, 120, 180), stop('c', 'assigned', 240, 360, 240, 300), stop('d', 'assigned', 360, 480, 360, 420)];
    expect(lateRisks('t', early, min(150), new Map())).toEqual([]);
  });

  it('ignores finished, cancelled and held jobs', () => {
    const odd = [stop('x', 'cancelled', 0, 60, 0, 600), stop('y', 'on_hold', 0, 60, 0, 600)];
    expect(lateRisks('t', odd, min(500), new Map())).toEqual([]);
  });
});

describe('reorder', () => {
  const item = { productId: 'p', description: 'Michelin Defender2 225/65R17', freeOnHand: 4, onOrder: 0, usedFromStock: 16 };

  it('orders up to three weeks of stock, in pairs, when less than a week is left', () => {
    // 16 in 28 days = 4/week. 4 on hand lasts 7 days: not yet. 3 on hand lasts 5.25 days: order 12-3 = 9 → 10.
    expect(reorderNeeds([item])).toEqual([]);
    expect(reorderNeeds([{ ...item, freeOnHand: 3 }])).toMatchObject([{ quantity: 10, perWeek: 4, daysOfCover: 5.2 }]);
  });

  it('counts stock already on order, ignores items not really stocked, and puts the most urgent first', () => {
    expect(reorderNeeds([{ ...item, freeOnHand: 0, onOrder: 8 }])).toEqual([]);
    expect(reorderNeeds([{ ...item, usedFromStock: 3, freeOnHand: 0 }])).toEqual([]);
    const both = reorderNeeds([{ ...item, productId: 'slow', freeOnHand: 3 }, { ...item, productId: 'out', freeOnHand: -2 }]);
    expect(both.map((n) => [n.productId, n.quantity])).toEqual([['out', 12], ['slow', 10]]);
  });
});
