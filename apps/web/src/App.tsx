import { useEffect, useRef, useState } from 'react';
import type { Tracking } from '@lugsy/contracts';
import { createClient, LugsyApiError } from '@lugsy/sdk';
import { demoTracking } from './demo';
import { describe, STEPS, tokenFromHash, windowLabel } from './tracking';

/*
 * The customer's tracking page: opened from the link in their booking messages (ADR 0028). It asks the
 * API for the job's progress and, while the technician is on the way, keeps asking every 15 seconds.
 * With no API configured (the preview) it plays a made-up appointment.
 */

const apiUrl = import.meta.env.VITE_LUGSY_API_URL as string | undefined;
const client = apiUrl ? createClient({ baseUrl: apiUrl }) : null;

type State = { kind: 'loading' } | { kind: 'missing' } | { kind: 'ready'; tracking: Tracking; stale: boolean; demo: boolean };

export function App() {
  const [token, setToken] = useState(() => tokenFromHash(location.hash));
  const [state, setState] = useState<State>({ kind: 'loading' });
  const demoStart = useRef(Date.now());
  const furthest = useRef<number | null>(null);

  useEffect(() => {
    const onHash = () => setToken(tokenFromHash(location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const demo = !client || !token;

    async function load() {
      if (demo) {
        const tracking = demoTracking(Date.now(), demoStart.current);
        setState({ kind: 'ready', tracking, stale: false, demo: true });
        timer = setTimeout(() => void load(), 1_000);
        return;
      }
      let next = 30_000;
      try {
        const tracking = await client.call('getTracking', { params: { token: token! } });
        if (!live) return;
        setState({ kind: 'ready', tracking, stale: false, demo: false });
        next = describe(tracking).refreshMs ?? 0;
      } catch (e) {
        if (!live) return;
        if (e instanceof LugsyApiError && (e.status === 404 || e.status === 422)) {
          setState({ kind: 'missing' });
          return;
        }
        // No connection: keep what is on screen and say it may be out of date.
        setState((s) => (s.kind === 'ready' ? { ...s, stale: true } : s));
      }
      if (next > 0) timer = setTimeout(() => void load(), next);
    }
    void load();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !demo) {
        clearTimeout(timer);
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [token]);

  if (state.kind === 'loading') return <main className="page"><div className="card center"><span className="spinner" aria-label="Loading" /></div></main>;
  if (state.kind === 'missing') {
    return (
      <main className="page">
        <header className="top"><span className="brand">Appointment tracking</span></header>
        <div className="card">
          <h1>This link is not active</h1>
          <p className="muted">Tracking links stop working a few days after the appointment. If you have a question, contact the company that booked it.</p>
        </div>
      </main>
    );
  }

  const t = state.tracking;
  const view = describe(t);
  if (t.phase === 'on_the_way' && t.etaMinutes !== null) furthest.current = Math.max(furthest.current ?? 0, t.etaMinutes, 5);
  if (t.phase !== 'on_the_way') furthest.current = null;
  const progress = t.phase === 'on_the_way' && t.etaMinutes !== null && furthest.current ? 1 - t.etaMinutes / furthest.current : null;

  return (
    <main className="page">
      <header className="top">
        <span className="brand">{t.company.name}</span>
        {state.demo && <span className="tag">Demo</span>}
      </header>

      <section className="card hero" aria-live="polite">
        <p className="when">{windowLabel(t.window, t.timeZone)}</p>
        <h1>{view.headline}</h1>
        {t.phase === 'on_the_way' && t.etaMinutes !== null ? (
          <p className="eta"><span className="eta-num">{t.etaMinutes <= 1 ? 'Now' : t.etaMinutes}</span>{t.etaMinutes > 1 && <span className="eta-unit">min</span>}</p>
        ) : null}
        <p className="muted">{view.detail}</p>
        {progress !== null && <Road progress={progress} />}
        {state.stale && <p className="stale">No connection. Showing the last update from {new Date(t.asOf).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>}
      </section>

      {view.step !== null && (
        <ol className="steps" aria-label="Appointment progress">
          {STEPS.map((label, i) => (
            <li key={label} className={i < view.step! ? 'past' : i === view.step ? 'now' : ''} aria-current={i === view.step ? 'step' : undefined}>
              <span className="dot" aria-hidden />
              {label}
            </li>
          ))}
        </ol>
      )}

      <footer className="foot">
        {state.demo ? 'A made-up appointment that plays on a loop. Real links show live progress from the technician’s phone.' : 'Updates by itself while the technician is on the way.'}
        <br />
        Powered by LUGSY
      </footer>
    </main>
  );
}

/** The van's progress toward the customer, drawn as a road. Not a map: distances are not to scale. */
function Road({ progress }: { progress: number }) {
  const p = Math.min(1, Math.max(0, progress));
  // A point on the road: the quadratic curve from (28,60) through control (150,8) to (272,60).
  const x = 28 + 244 * p;
  const y = 60 - 104 * p * (1 - p);
  return (
    <svg className="road" viewBox="0 0 300 96" role="img" aria-label={`The van is ${Math.round(p * 100)}% of the way to you`}>
      <path d="M28 60 Q150 8 272 60" fill="none" stroke="#E2E0D8" strokeWidth="10" strokeLinecap="round" />
      <path d="M28 60 Q150 8 272 60" fill="none" stroke="#0750C6" strokeWidth="10" strokeLinecap="round" pathLength={1} strokeDasharray={`${p} 1`} />
      <g transform={`translate(272 60)`}>
        <circle r="14" fill="#112842" />
        <path d="M-6 2 0 -5 6 2 V7 H-6Z" fill="#fff" />
      </g>
      <g transform={`translate(${x} ${y})`} className="van">
        <circle r="15" fill="#0750C6" stroke="#fff" strokeWidth="3" />
        <path d="M-7 3 V-3 H2 L6 1 V3Z" fill="#fff" />
      </g>
      <text x="28" y="90" fontSize="11" fill="#5B6068">Van</text>
      <text x="272" y="90" fontSize="11" fill="#5B6068" textAnchor="end">You</text>
    </svg>
  );
}
