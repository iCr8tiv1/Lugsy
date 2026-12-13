import type { Tracking } from '@lugsy/contracts';

/*
 * The demo the preview opens with: a made-up appointment that plays through on a loop: booked, then the
 * van drives in over about a minute, arrives, and the job finishes. No server, no real customer.
 */

const LOOP_MS = 90_000;

export function demoTracking(nowMs: number, startedMs: number): Tracking {
  const t = (nowMs - startedMs) % LOOP_MS;
  const start = new Date(startedMs);
  start.setMinutes(0, 0, 0);
  const window = { start: start.toISOString(), end: new Date(start.getTime() + 2 * 3_600_000).toISOString() };
  const base = {
    company: { name: 'Bay Tire Co' },
    window,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    technician: { firstName: 'Alex' },
    asOf: new Date(nowMs).toISOString(),
  };
  if (t < 8_000) return { ...base, phase: 'scheduled', van: null, etaMinutes: null };
  if (t < 68_000) {
    // 14 minutes away, closing in over 60 seconds along a gentle curve toward the customer.
    const f = (t - 8_000) / 60_000;
    const eta = Math.max(1, Math.round(14 * (1 - f)));
    const lat = 27.95 - 0.05 * f;
    const lng = -82.46 - 0.04 * f + 0.01 * Math.sin(f * Math.PI);
    return { ...base, phase: 'on_the_way', van: { lat, lng, headingDeg: 215, at: base.asOf }, etaMinutes: eta };
  }
  if (t < 82_000) return { ...base, phase: 'arrived', van: null, etaMinutes: null };
  return { ...base, phase: 'done', van: null, etaMinutes: null };
}
