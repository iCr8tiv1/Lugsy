import { useCallback, useMemo, useState } from 'react';
import type { Board } from '@lugsy/contracts';
import { Loading, statusLabel, StatusBadge, toast, todayIn, useConsole, useLoad, useSave, windowText } from '../components/ui';
import { JobPanel } from './JobPanel';
import { Suggestions } from './Suggestions';

const UNPLACED: Record<string, string> = { no_shift: 'No shift covers its window', van_cannot_handle: 'No van can take these wheels', no_room: 'No route has room', no_location: 'The job has no location' };
const EXCEPTION: Record<string, string> = {
  wrong_tire: 'Wrong tire', no_fit: 'Does not fit', lock_key_missing: 'Lock key missing', customer_absent: 'Customer not there', unsafe_site: 'Unsafe site',
  weather: 'Weather', wheel_damage: 'Wheel damage', van_breakdown: 'Van broke down', running_late: 'Running late', tires_late: 'Tires late',
  tires_unmatched: 'Tires do not match the order', other: 'Other problem',
};
const FINISHED = ['installed', 'paid', 'closed', 'cancelled', 'failed'];

/** The day on one screen: what needs a decision, each route with live job status, and positions. */
export function Today() {
  const { client, org, can } = useConsole();
  const [date, setDate] = useState(todayIn(org.timeZone));
  const [open, setOpen] = useState<string | null>(null);
  const board = useLoad(() => client.call('getBoard', { query: { date } }), [date]);
  const build = useSave('buildPlan');

  return (
    <div className="page">
      <div className="head">
        <h1>Today's board</h1>
        <div className="row">
          <label className="sr" htmlFor="day">Day</label>
          <input id="day" className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} style={{ width: 170 }} />
          <button className="btn" onClick={board.reload}>Refresh</button>
          {can('dispatch.manage') && (
            <button className="btn primary" disabled={build.busy} onClick={async () => {
              const r = await build.run({ body: { date } });
              if (r) {
                toast(`Routes built: ${r.routes.length} technician${r.routes.length === 1 ? '' : 's'}, ${r.unplaced.length} job${r.unplaced.length === 1 ? '' : 's'} not placed.`);
                board.reload();
              }
            }}>{build.busy ? 'Building…' : board.data?.plan ? 'Rebuild routes' : 'Build routes'}</button>
          )}
        </div>
      </div>
      {build.error && <div className="banner bad">{build.error}</div>}
      <Loading state={board}>{() => <BoardView board={board.data!} isToday={date === todayIn(org.timeZone)} onOpen={setOpen} />}</Loading>
      {open && <JobPanel jobId={open} onClose={() => setOpen(null)} onChanged={board.reload} />}
    </div>
  );
}

function BoardView({ board, isToday, onOpen }: { board: Board; isToday: boolean; onOpen: (jobId: string) => void }) {
  const { org, can } = useConsole();
  // Live suggestions supersede the plan's "running late" for the same job.
  const [suggested, setSuggested] = useState<{ jobs: ReadonlySet<string>; count: number }>({ jobs: new Set(), count: 0 });
  const onSuggestions = useCallback((jobs: ReadonlySet<string>, count: number) => setSuggested({ jobs, count }), []);
  const stops = board.routes.flatMap((r) => r.stops.map((s) => ({ ...s, route: r })));
  const all = [...stops.map((s) => s.status), ...board.unplaced.map((u) => u.status), ...board.notPlanned.map((n) => n.status)];
  const done = all.filter((s) => ['installed', 'paid', 'closed'].includes(s)).length;
  const late = stops.filter((s) => s.late && !FINISHED.includes(s.status) && !suggested.jobs.has(s.jobId));
  const exceptions = stops.filter((s) => s.exceptions.length > 0);
  const decisions = board.unplaced.length + board.notPlanned.length + late.length + exceptions.length + suggested.count;

  return (
    <>
      <div className="grid">
        <div className="card tile"><span className="muted">Jobs</span><span className="num">{all.length}</span></div>
        <div className="card tile"><span className="muted">Done</span><span className="num">{done}</span></div>
        <div className="card tile"><span className="muted">On the road</span><span className="num">{board.routes.length}</span><span className="muted small">technicians with a route</span></div>
        <div className={`card tile ${decisions ? 'bad' : ''}`}><span className="muted">Needs a decision</span><span className="num">{decisions}</span></div>
      </div>
      {!board.plan && <div className="banner">No routes for this day yet.{can('dispatch.manage') ? ' Build them to order the stops and spot what does not fit.' : ''}</div>}
      {board.plan && <p className="muted small">Plan {board.plan.number}, built {new Date(board.plan.builtAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} ({board.plan.trigger === 'scheduled' ? 'automatically' : 'by hand'}).</p>}

      <div className="cols">
        <section className="side" aria-label="Needs a decision">
          <h2>Needs a decision</h2>
          <Suggestions board={board} active={isToday} onOpen={onOpen} onLoaded={onSuggestions} />
          {exceptions.map((s) => (
            <article key={`x-${s.jobId}`} className="card alert">
              <div className="row" style={{ justifyContent: 'space-between' }}><span className="kicker bad">Exception</span><span className="muted small">{s.route.van?.name ?? s.route.technician.name}</span></div>
              <h3 style={{ marginTop: 4 }}>{s.exceptions.map((e) => EXCEPTION[e] ?? e).join(', ')}</h3>
              <p className="muted small" style={{ margin: '4px 0 8px' }}>Stop {s.sequence} · {s.city} · {windowText(s.window, board.timeZone)}</p>
              <button className="btn" onClick={() => onOpen(s.jobId)}>Open job</button>
            </article>
          ))}
          {late.map((s) => (
            <article key={`l-${s.jobId}`} className="card">
              <div className="row" style={{ justifyContent: 'space-between' }}><span className="kicker warn">Running late</span><span className="muted small">{s.route.technician.name}</span></div>
              <h3 style={{ marginTop: 4 }}>Stop {s.sequence} may miss its window</h3>
              <p className="muted small" style={{ margin: '4px 0 8px' }}>Planned arrival {new Date(s.eta).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: board.timeZone })}, window {windowText(s.window, board.timeZone)}.</p>
              <button className="btn" onClick={() => onOpen(s.jobId)}>Open job</button>
            </article>
          ))}
          {board.unplaced.map((u) => (
            <article key={`u-${u.jobId}`} className="card">
              <span className="kicker">Not placed</span>
              <h3 style={{ marginTop: 4 }}>{UNPLACED[u.reason] ?? u.reason}</h3>
              <p className="muted small" style={{ margin: '4px 0 8px' }}>{windowText(u.window, board.timeZone)} · {statusLabel(u.status)}</p>
              <button className="btn" onClick={() => onOpen(u.jobId)}>Assign by hand</button>
            </article>
          ))}
          {board.notPlanned.length > 0 && (
            <article className="card">
              <span className="kicker">Booked after the plan</span>
              <h3 style={{ marginTop: 4 }}>{board.notPlanned.length} job{board.notPlanned.length === 1 ? '' : 's'} not on a route</h3>
              <p className="muted small" style={{ margin: '4px 0 8px' }}>Rebuild routes to place {board.notPlanned.length === 1 ? 'it' : 'them'}, or open a job to assign it.</p>
              <div className="row">{board.notPlanned.slice(0, 6).map((n) => <button key={n.jobId} className="btn" onClick={() => onOpen(n.jobId)}>{windowText(n.window, board.timeZone).split(' · ')[1]}</button>)}</div>
            </article>
          )}
          {decisions === 0 && <div className="card muted">Nothing needs a decision right now.</div>}
        </section>

        <section className="main" aria-label="Routes">
          <Plot board={board} onOpen={onOpen} />
          <h2>Routes</h2>
          {board.routes.length === 0 && <div className="card muted">No routes yet.</div>}
          {board.routes.map((r) => {
            const finished = r.stops.filter((s) => FINISHED.includes(s.status)).length;
            const next = r.stops.find((s) => !FINISHED.includes(s.status));
            return (
              <div key={r.routeId} className="card route">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <h3>{r.van?.name ?? 'No van'} · {r.technician.name}</h3>
                  <span className="muted small">{finished} of {r.stops.length} done · {r.driveMinutes} min driving</span>
                </div>
                <div className="stops">
                  {r.stops.map((s) => (
                    <button key={s.jobId} className={`stop ${s.late ? 'late' : ''}`} onClick={() => onOpen(s.jobId)} aria-label={`Stop ${s.sequence}, ${s.city}, ${statusLabel(s.status)}`}>
                      <b>{s.sequence}</b> {s.city} · {new Date(s.eta).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: board.timeZone })} <StatusBadge status={s.status} />
                      {s.waitingForTires && <span className="muted small"> · waiting for tires</span>}
                    </button>
                  ))}
                </div>
                {next && <p className="muted small" style={{ margin: 0 }}>Next: stop {next.sequence}, {next.city}, {windowText(next.window, org.timeZone)}</p>}
              </div>
            );
          })}
        </section>
      </div>
    </>
  );
}

const COLORS = ['#0750C6', '#157347', '#8A5A00', '#7A2E8C', '#B3261E', '#0E7C86'];

/** Where today's stops are, coloured by route. Positions only, not a street map (maps come with routing). */
function Plot({ board, onOpen }: { board: Board; onOpen: (jobId: string) => void }) {
  const points = useMemo(() => board.routes.flatMap((r, i) => r.stops.filter((s) => s.point).map((s) => ({ ...s.point!, jobId: s.jobId, seq: s.sequence, color: COLORS[i % COLORS.length]!, route: r.technician.name }))), [board]);
  if (points.length < 2) return null;
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const pad = 30;
  const W = 800;
  const H = 320;
  const kx = (W - 2 * pad) / Math.max(maxLng - minLng, 1e-4);
  const ky = (H - 2 * pad) / Math.max(maxLat - minLat, 1e-4);
  const k = Math.min(kx, ky);
  const x = (lng: number) => pad + (lng - minLng) * k + (W - 2 * pad - (maxLng - minLng) * k) / 2;
  const y = (lat: number) => H - pad - (lat - minLat) * k - (H - 2 * pad - (maxLat - minLat) * k) / 2;
  const byRoute = board.routes.map((r, i) => ({ color: COLORS[i % COLORS.length]!, pts: r.stops.filter((s) => s.point).map((s) => [x(s.point!.lng), y(s.point!.lat)] as const) }));
  return (
    <figure className="card" style={{ margin: 0, padding: 8 }}>
      <svg className="plot" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Where today's stops are, by route">
        {byRoute.map((r, i) => <polyline key={i} points={r.pts.map((p) => p.join(',')).join(' ')} fill="none" stroke={r.color} strokeWidth={3} strokeDasharray="2 6" strokeLinecap="round" />)}
        {points.map((p) => (
          <g key={p.jobId} transform={`translate(${x(p.lng)} ${y(p.lat)})`} onClick={() => onOpen(p.jobId)} style={{ cursor: 'pointer' }}>
            <title>{`${p.route}, stop ${p.seq}`}</title>
            <circle r={12} fill={p.color} stroke="#fff" strokeWidth={2} />
            <text y={4} textAnchor="middle" fontSize={11} fontWeight={700} fill="#fff">{p.seq}</text>
          </g>
        ))}
      </svg>
      <figcaption className="muted small" style={{ padding: '6px 4px 0' }}>Stops by route, to scale but without streets.</figcaption>
    </figure>
  );
}
