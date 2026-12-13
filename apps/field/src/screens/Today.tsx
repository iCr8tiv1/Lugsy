import { useState } from 'react';
import { AccountSheet } from '../components/AccountSheet';
import { Chevron, Clock, User } from '../components/icons';
import { SyncBar } from '../components/SyncBar';
import { clockTime, dayLabel, isFinished, Sheet, statusChip, timeWindow, toast, useField, vehicleName } from '../components/ui';

export function Today({ openJob }: { openJob: (jobId: string) => void }) {
  const [state, session] = useField();
  const [account, setAccount] = useState(false);
  const [clockingOut, setClockingOut] = useState(false);
  const day = session.day();

  if (!day) {
    return (
      <div className="app">
        <header className="head"><div className="head-row"><span className="sub">{state.org.name}</span></div><h1 className="h">Today's route</h1></header>
        <SyncBar />
        {state.loading ? (
          <main className="content" aria-busy="true" aria-label="Loading your day">
            {[0, 1, 2].map((i) => <div key={i} className="card skel-stop"><span className="skel" /><div><span className="skel" style={{ width: '60%', height: 15 }} /><span className="skel" style={{ width: '85%', height: 12, marginTop: 10 }} /><span className="skel" style={{ width: '40%', height: 12, marginTop: 8 }} /></div></div>)}
          </main>
        ) : <div className="empty"><p>Your day has not loaded yet. It will appear when you have signal.</p></div>}
      </div>
    );
  }

  const stops = day.stops;
  const done = stops.filter((s) => isFinished(s.status)).length;
  const tiresOnVan = stops.filter((s) => !isFinished(s.status)).reduce((n, s) => n + s.tires.reduce((m, t) => m + t.quantity, 0), 0);
  const next = stops.find((s) => !isFinished(s.status));
  const clockedIn = session.clockedIn();
  const clockedOut = session.clockedOut();
  const shift = day.shift;

  async function primary() {
    if (shift && clockedIn && !next) return setClockingOut(true);
    if (shift && !clockedIn) {
      await session.clockIn();
      toast('Clocked in. Have a good day.');
      return;
    }
    if (!next) return;
    if (next.status === 'assigned') {
      await session.advance(next.jobId);
      toast(`On your way to stop ${next.sequence}.`);
    }
    openJob(next.jobId);
  }

  const primaryLabel = shift && clockedOut ? null
    : shift && !clockedIn ? 'Clock in to start your day'
    : !next ? (shift ? 'Clock out' : null)
      : next.status === 'assigned' ? `Head to stop ${next.sequence}`
        : `Continue stop ${next.sequence}`;

  return (
    <div className="app">
      <header className="head">
        <div className="head-row">
          <span className="sub">{dayLabel(day.date)}{day.van ? ` · ${day.van.name}` : ''}</span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {shift && (clockedOut
              ? <span className="pill on-navy"><Clock width={14} height={14} />{shift.clockOutAt ? `Clocked out ${clockTime(shift.clockOutAt, day.timeZone)}` : 'Clocked out'}</span>
              : clockedIn
                ? <span className="pill on-navy live">{shift.clockInAt ? `Clocked in ${clockTime(shift.clockInAt, day.timeZone)}` : 'Clocked in'}</span>
                : <span className="pill on-navy"><Clock width={14} height={14} />Not clocked in</span>)}
            <button className="icon-btn" aria-label="Account and settings" onClick={() => setAccount(true)}><User /></button>
          </div>
        </div>
        <h1 className="h">Today's route</h1>
        <div className="tiles">
          <div className="tile"><span className="num">{stops.length}</span><span>stops</span></div>
          <div className="tile"><span className="num">{tiresOnVan}</span><span>tires to fit</span></div>
          <div className="tile"><span className="num">{done}/{stops.length}</span><span>done</span></div>
        </div>
      </header>
      <SyncBar />
      <main className="content">
        {stops.length === 0 && <div className="empty"><p className="h" style={{ fontSize: 18, color: 'var(--ink)' }}>No stops today</p><p>When the office plans your route it shows up here.</p></div>}
        {stops.map((stop) => {
          const site = state.sites[stop.jobId];
          const chip = statusChip(stop.status);
          const finished = isFinished(stop.status);
          const isNext = stop.jobId === next?.jobId;
          const tires = stop.tires.map((t) => `${t.quantity} × ${t.description}`).join(', ');
          return (
            <button key={stop.jobId} className={`card ${isNext ? 'primary' : ''} ${finished ? 'done' : ''}`} onClick={() => openJob(stop.jobId)}>
              <div className="stop">
                <div className={`stop-num ${finished ? 'done' : ''}`}>{stop.sequence}</div>
                <div>
                  <h2 className="h">{vehicleName(site, `Stop in ${stop.city}`)}</h2>
                  <div className="muted small">{timeWindow(stop.window, day.timeZone)}{stop.late ? ' · running late' : ''}</div>
                  <div className="small" style={{ marginTop: 4 }}>{tires}{site?.location ? ` · ${site.location.address.line1}` : ` · ${stop.city}`}</div>
                  <div className="chips">
                    {isNext && stop.status === 'assigned' && <span className="chip blue">Next</span>}
                    {(stop.status !== 'assigned' || !isNext) && <span className={`chip ${chip.tone}`}>{chip.label}</span>}
                    {stop.checklist.required > 0 && !finished && stop.status !== 'assigned' && <span className="chip">{stop.checklist.done}/{stop.checklist.required} checks</span>}
                  </div>
                </div>
                <Chevron className="chevron" />
              </div>
            </button>
          );
        })}
        {day.otherJobs.length > 0 && (
          <>
            <div className="section-title">Also assigned today</div>
            {day.otherJobs.map((j) => (
              <button key={j.jobId} className="card" onClick={() => openJob(j.jobId)}>
                <div className="stop"><div className="stop-num">+</div><div><h2 className="h">{vehicleName(state.sites[j.jobId], 'Added job')}</h2><div className="muted small">{timeWindow(j.window, day.timeZone)}</div></div><Chevron className="chevron" /></div>
              </button>
            ))}
          </>
        )}
      </main>
      {primaryLabel && (
        <div className="dock"><div className="dock-inner"><button className={`btn ${!next && clockedIn ? 'dark' : 'primary'}`} onClick={() => void primary()}>{primaryLabel}</button></div></div>
      )}
      {account && <AccountSheet onClose={() => setAccount(false)} onClockOut={clockedIn ? () => { setAccount(false); setClockingOut(true); } : null} />}
      {clockingOut && <ClockOutSheet onClose={() => setClockingOut(false)} />}
    </div>
  );
}

/** Ending the shift: says what is left open first, so nothing is forgotten at the end of the day. */
function ClockOutSheet({ onClose }: { onClose: () => void }) {
  const [, session] = useField();
  const day = session.day();
  const [busy, setBusy] = useState(false);
  const stops = day?.stops ?? [];
  const open = stops.filter((s) => !isFinished(session.jobStatus(s.jobId))).length;
  const unpaid = stops.filter((s) => session.jobStatus(s.jobId) === 'installed').length;

  async function clockOut() {
    setBusy(true);
    const r = await session.clockOut();
    setBusy(false);
    toast(r.ok ? 'Clocked out. Good work today.' : r.message);
    if (r.ok) onClose();
  }

  return (
    <Sheet title="Clock out?" onClose={onClose}>
      {open > 0 && <p className="note">{open === 1 ? '1 stop is' : `${open} stops are`} not finished. The office will see {open === 1 ? 'it' : 'them'} as still open.</p>}
      {unpaid > 0 && <p className="note">{unpaid === 1 ? '1 finished job has' : `${unpaid} finished jobs have`} not been paid yet.</p>}
      {open === 0 && unpaid === 0 && <p className="muted small">Every stop is done and paid. Location sharing stops when you clock out.</p>}
      <div className="actions">
        <button className="btn ghost" onClick={onClose}>Not yet</button>
        <button className="btn dark" disabled={busy} onClick={() => void clockOut()}>Clock out</button>
      </div>
    </Sheet>
  );
}
