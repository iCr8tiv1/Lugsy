import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { FieldSession, FieldState, JobSite } from '../data/session';

export const SessionContext = createContext<FieldSession | null>(null);

export function useSession(): FieldSession {
  const s = useContext(SessionContext);
  if (!s) throw new Error('No session');
  return s;
}

/** Re-renders whenever the session's state changes. */
export function useField(): [FieldState, FieldSession] {
  const session = useSession();
  const state = useSyncExternalStore(session.subscribe, session.getState);
  return [state, session];
}

export function Sheet({ title, onClose, children, labelledBy }: { title: string; onClose: () => void; children: ReactNode; labelledBy?: string }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const id = labelledBy ?? `sheet-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true" aria-labelledby={id}>
        <div className="grab" />
        <h2 className="h" id={id}>{title}</h2>
        {children}
      </div>
    </div>
  );
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
const toastListeners = new Set<(m: string | null) => void>();
export function toast(message: string) {
  for (const fn of toastListeners) fn(message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastListeners.forEach((fn) => fn(null)), 3200);
}
export function Toasts() {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    toastListeners.add(setMessage);
    return () => void toastListeners.delete(setMessage);
  }, []);
  return message ? <div className="toast" role="status">{message}</div> : null;
}

// Formatting -------------------------------------------------------------

export function timeWindow(w: { start: string; end: string }, timeZone: string): string {
  const fmt = (iso: string, withPeriod: boolean) => {
    const parts = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).formatToParts(new Date(iso));
    const hour = parts.find((p) => p.type === 'hour')?.value ?? '';
    const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
    const period = parts.find((p) => p.type === 'dayPeriod')?.value ?? '';
    return `${hour}${minute === '00' ? '' : `:${minute}`}${withPeriod ? ` ${period}` : ''}`;
  };
  const period = (iso: string) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', timeZone }).formatToParts(new Date(iso)).find((p) => p.type === 'dayPeriod')?.value;
  const same = period(w.start) === period(w.end);
  return `${fmt(w.start, !same)}–${fmt(w.end, true)}`;
}

export function clockTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
}

export function dayLabel(date: string): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));
}

export function vehicleName(site: JobSite | undefined, fallback: string): string {
  const v = site?.vehicle;
  if (!v) return fallback;
  return [v.year, v.make, v.model].filter(Boolean).join(' ') || fallback;
}

export function statusChip(status: string): { label: string; tone: '' | 'blue' | 'ok' | 'warn' } {
  switch (status) {
    case 'en_route': return { label: 'On the way', tone: 'blue' };
    case 'on_site': return { label: 'On site', tone: 'warn' };
    case 'installed': case 'paid': case 'closed': return { label: 'Done', tone: 'ok' };
    case 'on_hold': return { label: 'On hold', tone: 'warn' };
    case 'cancelled': case 'failed': return { label: status === 'failed' ? 'Could not finish' : 'Cancelled', tone: '' };
    default: return { label: 'Scheduled', tone: '' };
  }
}

export const isFinished = (status: string) => ['installed', 'paid', 'closed', 'cancelled', 'failed'].includes(status);

export function mapsLink(site: JobSite | undefined, point: { lat: number; lng: number } | null): string | null {
  const loc = site?.location;
  const dest = loc ? `${loc.lat},${loc.lng}` : point ? `${point.lat},${point.lng}` : null;
  return dest ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving` : null;
}
