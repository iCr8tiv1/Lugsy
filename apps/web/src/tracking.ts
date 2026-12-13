import type { Tracking } from '@lugsy/contracts';

/*
 * What the tracking page says for each stage. Pure, so it is tested without a browser.
 */

export interface TrackingView {
  headline: string;
  detail: string;
  /** Booked, On the way, Arrived, Done: which one is current (0-3), or null for held or cancelled. */
  step: number | null;
  /** How often to ask again, in ms; null to stop. */
  refreshMs: number | null;
}

export const STEPS = ['Booked', 'On the way', 'Arrived', 'Done'] as const;

export function windowLabel(w: { start: string; end: string }, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(new Date(w.start));
  const time = (iso: string) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso)).replace(':00', '');
  return `${day} · ${time(w.start)}–${time(w.end)}`;
}

export function describe(t: Tracking): TrackingView {
  const who = t.technician?.firstName ?? 'Your technician';
  switch (t.phase) {
    case 'on_the_way':
      return {
        headline: `${who} is on the way`,
        detail: t.etaMinutes === null ? 'Location will show when the van next reports in.' : t.etaMinutes <= 1 ? 'Arriving now.' : `About ${t.etaMinutes} minutes away.`,
        step: 1,
        refreshMs: 15_000,
      };
    case 'arrived':
      return { headline: `${who} has arrived`, detail: 'Your tires are being fitted now.', step: 2, refreshMs: 60_000 };
    case 'done':
      return { headline: 'All done', detail: `Thank you for choosing ${t.company.name}.`, step: 3, refreshMs: null };
    case 'on_hold':
      return { headline: 'Your appointment is on hold', detail: `${t.company.name} will be in touch about a new time.`, step: null, refreshMs: 120_000 };
    case 'cancelled':
      return { headline: 'This appointment was cancelled', detail: `If you did not expect this, contact ${t.company.name}.`, step: null, refreshMs: null };
    case 'scheduled':
      return {
        headline: "You're booked",
        detail: t.technician ? `${t.technician.firstName} will be your technician. We'll show the van here once they're on the way.` : "We'll show the van here once your technician is on the way.",
        step: 0,
        refreshMs: 60_000,
      };
  }
}

/** The token from the page address: …/#<token>. Kept in the fragment so it never reaches a server log. */
export function tokenFromHash(hash: string): string | null {
  const t = hash.replace(/^#\/?/, '');
  return /^[A-Za-z0-9_-]{32}$/.test(t) ? t : null;
}
