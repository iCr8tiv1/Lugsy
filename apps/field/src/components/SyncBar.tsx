import { useState } from 'react';
import { Alert, Check, Cloud, CloudOff } from './icons';
import { Sheet, useField } from './ui';

/** One line under the header: what is waiting to send and why, with the details a tap away. */
export function SyncBar() {
  const [state, session] = useField();
  const [open, setOpen] = useState(false);
  const waiting = state.outbox.queue.length;
  const failed = state.outbox.failed.length;
  const notice = session.notice();

  let banner = null;
  if (failed > 0) {
    banner = (
      <div className="banner bad" role="alert">
        <Alert />
        <span>{failed === 1 ? '1 thing' : `${failed} things`} could not be saved.</span>
        <button onClick={() => setOpen(true)}>Review</button>
      </div>
    );
  } else if (notice) {
    banner = (
      <div className={`banner ${state.stop === 'signed_out' ? 'bad' : 'offline'}`} role="status">
        <CloudOff />
        <span>{waiting > 0 ? `${waiting} waiting to send. ` : ''}{notice}</span>
        {waiting > 0 ? <button onClick={() => setOpen(true)}>View</button> : state.notice ? <button onClick={() => session.clearNotice()}>OK</button> : null}
      </div>
    );
  } else if (waiting > 0) {
    banner = (
      <div className="banner offline" role="status">
        <span className="spinner" aria-hidden />
        <span>Sending {waiting === 1 ? '1 update' : `${waiting} updates`}…</span>
        <button onClick={() => setOpen(true)}>View</button>
      </div>
    );
  }

  return (
    <>
      {banner}
      {open && (
        <Sheet title="Saved on this phone" onClose={() => setOpen(false)}>
          <p className="muted small">Everything you do is saved here first and sent in order as soon as there is signal. Nothing is lost if the app closes.</p>
          {failed > 0 && (
            <div className="card" style={{ marginTop: 12 }}>
              <div className="section-title" style={{ margin: '0 0 8px' }}>Not saved</div>
              {state.outbox.failed.map((f) => (
                <div className="queue-item" key={f.action.id}>
                  <Alert style={{ color: 'var(--bad-ink)' }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 600 }}>{f.action.label}</div>
                    <div className="small" style={{ color: 'var(--bad-ink)' }}>{f.title}{f.detail ? ` ${f.detail}` : ''}</div>
                  </div>
                  <button className="btn ghost small" onClick={() => void session.dismissFailed(f.action.id)}>Dismiss</button>
                </div>
              ))}
            </div>
          )}
          <div className="card" style={{ marginTop: 12 }}>
            <div className="section-title" style={{ margin: '0 0 8px' }}>Waiting to send</div>
            {waiting === 0 ? (
              <div className="queue-item"><Check style={{ color: 'var(--ok)' }} /><span>All sent{state.lastSyncedAt ? ` · updated ${new Date(state.lastSyncedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}</span></div>
            ) : (
              state.outbox.queue.map((a) => (
                <div className="queue-item" key={a.id}>
                  <Cloud style={{ color: 'var(--amber-ink)' }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 600 }}>{a.label}</div>
                    <div className="small muted">Saved {new Date(a.queuedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{a.kind === 'photo' ? ' · photo' : ''}</div>
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="actions">
            <button className="btn ghost" onClick={() => setOpen(false)}>Close</button>
            <button className="btn primary" disabled={state.syncing || waiting === 0} onClick={() => void session.syncNow()}>{state.syncing ? 'Sending…' : 'Send now'}</button>
          </div>
        </Sheet>
      )}
    </>
  );
}
