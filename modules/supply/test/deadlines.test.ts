import { describe, expect, it } from 'vitest';
import { deadlines } from '../src/domain/gateway';

const H = 3_600_000;
describe('supply deadlines', () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  it('counts back from the window by the lead times', () => {
    const r = deadlines(now + 72 * H, now, { confirmLeadHours: 24, receiveLeadHours: 3 });
    expect([(r.confirmBy - now) / H, (r.receiveBy - now) / H]).toEqual([48, 69]);
  });
  it('gives a job booked late at least an hour, and never confirms after the tires are due', () => {
    const r = deadlines(now + 5 * H, now, { confirmLeadHours: 24, receiveLeadHours: 3 });
    expect([(r.confirmBy - now) / H, (r.receiveBy - now) / H]).toEqual([1, 2]);
    const tight = deadlines(now + 2 * H, now, { confirmLeadHours: 24, receiveLeadHours: 3 });
    expect([(tight.confirmBy - now) / H, (tight.receiveBy - now) / H]).toEqual([1, 1]);
  });
});
