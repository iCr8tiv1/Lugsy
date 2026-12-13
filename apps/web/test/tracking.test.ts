import { describe as group, expect, it } from 'vitest';
import type { Tracking } from '@lugsy/contracts';
import { demoTracking } from '../src/demo';
import { describe, tokenFromHash, windowLabel } from '../src/tracking';

const base: Tracking = {
  company: { name: 'Bay Tire Co' },
  phase: 'scheduled',
  window: { start: '2026-12-14T13:00:00Z', end: '2026-12-14T15:00:00Z' },
  timeZone: 'America/New_York',
  technician: null,
  van: null,
  etaMinutes: null,
  asOf: '2026-12-14T13:30:00Z',
};

group('the tracking page', () => {
  it('says where things stand and how often to ask again', () => {
    expect(describe(base)).toMatchObject({ headline: "You're booked", step: 0, refreshMs: 60_000 });
    expect(describe({ ...base, phase: 'on_the_way', technician: { firstName: 'Alex' }, etaMinutes: 12 })).toEqual({ headline: 'Alex is on the way', detail: 'About 12 minutes away.', step: 1, refreshMs: 15_000 });
    expect(describe({ ...base, phase: 'on_the_way', etaMinutes: 1 }).detail).toBe('Arriving now.');
    expect(describe({ ...base, phase: 'on_the_way' }).detail).toMatch(/next reports in/);
    expect(describe({ ...base, phase: 'arrived', technician: { firstName: 'Alex' } }).headline).toBe('Alex has arrived');
    expect(describe({ ...base, phase: 'done' })).toMatchObject({ step: 3, refreshMs: null });
    expect(describe({ ...base, phase: 'cancelled' })).toMatchObject({ step: null, refreshMs: null });
  });

  it('shows the window in the company time zone', () => {
    expect(windowLabel(base.window, base.timeZone)).toBe('Mon, Dec 14 · 8 AM–10 AM');
  });

  it('reads the token only from a well-formed fragment', () => {
    const t = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
    expect(tokenFromHash(`#${t}`)).toBe(t);
    expect(tokenFromHash(`#/${t}`)).toBe(t);
    expect(tokenFromHash('#short')).toBeNull();
    expect(tokenFromHash('')).toBeNull();
  });

  it('plays the demo through booked, on the way with a falling estimate, arrived and done', () => {
    const start = Date.UTC(2026, 11, 14, 13, 0);
    expect(demoTracking(start + 1_000, start).phase).toBe('scheduled');
    const early = demoTracking(start + 10_000, start);
    const late = demoTracking(start + 60_000, start);
    expect(early.phase).toBe('on_the_way');
    expect(late.etaMinutes!).toBeLessThan(early.etaMinutes!);
    expect(demoTracking(start + 75_000, start).phase).toBe('arrived');
    expect(demoTracking(start + 85_000, start).phase).toBe('done');
    expect(demoTracking(start + 91_000, start).phase).toBe('scheduled');
  });
});
