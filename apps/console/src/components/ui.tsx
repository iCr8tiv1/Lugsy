import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { EndpointInput, EndpointOutput, Endpoints, MyOrganization, OperationId } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';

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
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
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
  return { ...state, reload: useCallback(() => setTick((t) => t + 1), []) };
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

export function Panel({ title, onClose, children, actions }: { title: string; onClose: () => void; children: ReactNode; actions?: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="panel" role="dialog" aria-modal="true" aria-label={title}>
        <div className="head">
          <h2>{title}</h2>
          <div className="row">{actions}<button className="btn" onClick={onClose} aria-label="Close">Close</button></div>
        </div>
        {children}
      </aside>
    </div>
  );
}

export function Loading({ state, children }: { state: { error: string | null; loading: boolean; data: unknown; reload: () => void }; children: () => ReactNode }) {
  if (state.data === null && state.loading) return <div className="card empty"><span className="spin" aria-label="Loading" /></div>;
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
  return m ? <div className="toast" role="status">{m}</div> : null;
}

// Formatting -------------------------------------------------------------

export const money = (cents: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
export const dateTime = (iso: string, timeZone: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
export function windowText(w: { start: string; end: string }, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(new Date(w.start));
  const t = (iso: string) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso)).replace(':00', '');
  return `${day} · ${t(w.start)}–${t(w.end)}`;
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
