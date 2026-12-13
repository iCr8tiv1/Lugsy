import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { EndpointInput, EndpointOutput, Endpoints, MyOrganization, OperationId } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';
import { IconClose } from './icons';

/* The console's shared pieces: the API client for the chosen organization, loading, saving, panels. */

export interface ConsoleContext {
  client: LugsyClient;
  org: MyOrganization;
  user: { id: string; name: string };
  demo: boolean;
  can: (permission: string) => boolean;
}
export const Ctx = createContext<ConsoleContext | null>(null);
export function useConsole(): ConsoleContext {
  const c = useContext(Ctx);
  if (!c) throw new Error('no console context');
  return c;
}

/** A message a person can act on, from an API error. */
export function problemText(e: unknown): string {
  if (e instanceof LugsyApiError) return [e.problem?.title, e.problem?.detail].filter(Boolean).join('. ') || `Request failed (${e.status})`;
  return 'No connection to LUGSY. Check your internet and try again.';
}

/** Loads data for a screen; reload() fetches again. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { data: T | null; error: string | null; loading: boolean; reload: () => void; set: (update: (data: T) => T) => void } {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    load().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (e: unknown) => live && setState((s) => ({ data: s.data, error: problemText(e), loading: false })),
    );
    return () => {
      live = false;
    };
  }, [...deps, tick]);
  return {
    ...state,
    reload: useCallback(() => setTick((t) => t + 1), []),
    // Shows a known result at once (an answer the API just gave, or a change that is about to be sent),
    // while a reload brings the rest in behind it.
    set: useCallback((update: (data: T) => T) => setState((s) => (s.data === null ? s : { ...s, data: update(s.data) })), []),
  };
}

/**
 * Saves through the API with an Idempotency-Key kept for the life of the form: pressing Save again
 * after a lost answer repeats the same request instead of doing it twice (rule 7). reset() starts a new one.
 */
export function useSave<K extends OperationId>(operation: K) {
  const { client } = useConsole();
  const key = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const run = useCallback(
    async (input: Omit<EndpointInput<Endpoints[K]>, 'idempotencyKey'>): Promise<EndpointOutput<Endpoints[K]> | null> => {
      setBusy(true);
      setError(null);
      setCode(null);
      try {
        const out = await client.call(operation, { ...(input as object), idempotencyKey: key.current } as EndpointInput<Endpoints[K]>);
        key.current = crypto.randomUUID();
        return out;
      } catch (e) {
        // A refusal will be refused again with the same key, so the next try gets a new one.
        if (e instanceof LugsyApiError) key.current = crypto.randomUUID();
        setError(problemText(e));
        setCode(e instanceof LugsyApiError ? (e.code ?? null) : null);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [client, operation],
  );
  return { run, busy, error, code, setError };
}

// Routes ------------------------------------------------------------------
// The address is #screen or #screen/item: #jobs/<id> opens a job, #jobs/new starts a booking. The
// command bar, shortcuts and links all move around by changing it, so the back button works too.

export interface Route { screen: string; item: string | null }
export function parseRoute(hash: string): Route {
  const [screen = '', item = ''] = hash.replace(/^#\/?/, '').split('/');
  return { screen: screen || 'today', item: item || null };
}
export function go(screen: string, item: string | null = null) {
  location.hash = item ? `${screen}/${item}` : screen;
}
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
/** The item part of the address while this screen is open, and a way to set or clear it. */
export function useItem(screen: string): [string | null, (item: string | null) => void] {
  const route = useRoute();
  return [route.screen === screen ? route.item : null, (item) => go(screen, item)];
}

export function Panel({ title, onClose, children, actions, wide, footer }: { title: string; onClose: () => void; children: ReactNode; actions?: ReactNode; wide?: boolean; footer?: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`panel${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="panel-head">
          <h2>{title}</h2>
          <div className="row">{actions}<button className="btn icon ghost" onClick={onClose} aria-label="Close"><IconClose /></button></div>
        </div>
        <div className="panel-body">{children}</div>
        {footer && <div className="panel-foot">{footer}</div>}
      </div>
    </div>
  );
}

/** Placeholder shapes while data loads, in the layout of what is coming. */
export function Skeleton({ kind = 'table', rows = 5 }: { kind?: 'table' | 'cards' | 'detail' | undefined; rows?: number }) {
  if (kind === 'cards') return <div className="skel-cards" aria-busy="true" aria-label="Loading">{Array.from({ length: Math.min(rows, 3) }, (_, i) => <div key={i} className="card"><span className="skel" style={{ width: '40%', height: 12 }} /><span className="skel" style={{ width: '75%', height: 16, marginTop: 10 }} /><span className="skel" style={{ width: '55%', height: 12, marginTop: 8 }} /></div>)}</div>;
  if (kind === 'detail') return <div className="card" aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <span key={i} className="skel" style={{ width: `${85 - ((i * 13) % 40)}%`, height: 14, marginTop: i ? 12 : 0 }} />)}</div>;
  return (
    <div className="table-wrap" aria-busy="true" aria-label="Loading">
      <div className="skel-row head"><span className="skel" style={{ width: '18%' }} /><span className="skel" style={{ width: '12%' }} /><span className="skel" style={{ width: '30%' }} /></div>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="skel-row"><span className="skel" style={{ width: '22%' }} /><span className="skel" style={{ width: '10%' }} /><span className="skel" style={{ width: `${26 + ((i * 17) % 22)}%` }} /><span className="skel" style={{ width: '9%', marginLeft: 'auto' }} /></div>)}
    </div>
  );
}

export function Loading({ state, children, skeleton }: { state: { error: string | null; loading: boolean; data: unknown; reload: () => void }; children: () => ReactNode; skeleton?: 'table' | 'cards' | 'detail' }) {
  if (state.data === null && state.loading) return <Skeleton kind={skeleton} />;
  if (state.data === null && state.error) return <div className="card"><p className="error">{state.error}</p><button className="btn" onClick={state.reload}>Try again</button></div>;
  return <>{state.error && <div className="banner bad">{state.error}</div>}{children()}</>;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
const toastSubs = new Set<(m: string | null) => void>();
export function toast(m: string) {
  toastSubs.forEach((f) => f(m));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastSubs.forEach((f) => f(null)), 3500);
}
export function Toasts() {
  const [m, setM] = useState<string | null>(null);
  useEffect(() => {
    toastSubs.add(setM);
    return () => void toastSubs.delete(setM);
  }, []);
  return <div className="toast-host" role="status" aria-live="polite">{m && <div className="toast" key={m}>{m}</div>}</div>;
}

// Formatting -------------------------------------------------------------

/** +18135550142 as (813) 555-0142; other numbers as stored. */
export function phoneText(e164: string | null | undefined): string {
  if (!e164) return '';
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

export const money = (cents: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
export const dateTime = (iso: string, timeZone: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
export function windowText(w: { start: string; end: string }, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(new Date(w.start));
  const t = (iso: string) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso)).replace(':00', '');
  return `${day} · ${t(w.start)}–${t(w.end)}`;
}
/** "Today", "Tomorrow" or "Mon, Dec 14": the heading for a day's group of jobs. */
export function dayHeading(iso: string, timeZone: string, now = new Date()): string {
  const key = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(d);
  const k = key(new Date(iso));
  if (k === key(now)) return 'Today';
  if (k === key(new Date(now.getTime() + 86_400_000))) return 'Tomorrow';
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(new Date(iso));
}
/** "8–10 AM" or "11 AM–1 PM": a window's hours without the day. */
export function hoursText(w: { start: string; end: string }, timeZone: string): string {
  const parts = (iso: string) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso)).replace(':00', '');
  const [a, b] = [parts(w.start), parts(w.end)];
  const [aT, aP] = a.split(' ');
  const [bT, bP] = b.split(' ');
  return aP === bP ? `${aT}–${bT} ${bP}` : `${a}–${b}`;
}
/** yyyy-mm-dd for "today" in the organization's time zone. */
export const todayIn = (timeZone: string, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);

const STATUS: Record<string, [string, string]> = {
  draft: ['Draft', ''], booked: ['Booked', ''], tires_ordered: ['Tires ordered', ''], tires_received: ['Tires in', ''],
  assigned: ['Assigned', ''], en_route: ['On the way', 'blue'], on_site: ['On site', 'warn'], installed: ['Installed', 'ok'],
  paid: ['Paid', 'ok'], closed: ['Closed', 'ok'], on_hold: ['On hold', 'warn'], rescheduled: ['Rescheduled', 'warn'],
  cancelled: ['Cancelled', 'bad'], failed: ['Could not finish', 'bad'],
};
export const statusLabel = (s: string) => STATUS[s]?.[0] ?? s;
export function StatusBadge({ status }: { status: string }) {
  const [label, tone] = STATUS[status] ?? [status, ''];
  return <span className={`badge ${tone}`}>{label}</span>;
}
export const ROLE_NAMES: Record<string, string> = { owner: 'Owner', admin: 'Admin', dispatcher: 'Dispatcher', technician: 'Technician', bookkeeper: 'Bookkeeper' };
export const roleName = (k: string) => ROLE_NAMES[k] ?? k.replace(/_/g, ' ');

/** What each job exception code means, in plain words. */
export const EXCEPTION: Record<string, string> = {
  wrong_tire: 'Wrong tire', no_fit: 'Does not fit', lock_key_missing: 'Lock key missing', customer_absent: 'Customer not there', unsafe_site: 'Unsafe site',
  weather: 'Weather', wheel_damage: 'Wheel damage', van_breakdown: 'Van broke down', running_late: 'Running late', tires_late: 'Tires late',
  tires_unmatched: 'Tires do not match the order', other: 'Other problem',
};
