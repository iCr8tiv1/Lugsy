import { useState } from 'react';
import { setThemeChoice, themeChoice, type ThemeChoice } from '@lugsy/design/theme';
import { Sheet, useField } from './ui';

export function AccountSheet({ onClose, onClockOut }: { onClose: () => void; onClockOut: (() => void) | null }) {
  const [state, session] = useField();
  const [confirming, setConfirming] = useState<number | null>(null);
  const [theme, setTheme] = useState<ThemeChoice>(themeChoice());

  async function signOut(force = false) {
    const r = await session.signOut(force);
    if (!r.ok) setConfirming(r.waiting);
  }

  return (
    <Sheet title={state.user.name} onClose={onClose}>
      <p className="muted small">{state.org.name}{state.user.email ? `, ${state.user.email}` : ''}</p>
      {state.mode === 'demo' && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="toggle">
            <div>
              <div style={{ fontWeight: 600 }}>No signal</div>
              <div className="small muted">Try the app in a dead zone. Keep working; everything sends when you switch this off.</div>
            </div>
            <button className="switch" role="switch" aria-checked={state.demoOffline} aria-label="Simulate no signal" onClick={() => session.setDemoOffline(!state.demoOffline)} />
          </div>
          <div className="small muted">This is a demo with made-up customers. It starts fresh when you reload.</div>
        </div>
      )}
      <div style={{ marginTop: 16 }}>
        <div style={{ fontWeight: 600 }}>Appearance</div>
        <div className="small muted">Dark is easier on the eyes at night. Phone setting follows your phone.</div>
        <div className="seg" role="radiogroup" aria-label="Appearance">
          {(['system', 'light', 'dark'] as const).map((c) => (
            <button key={c} role="radio" aria-checked={theme === c} onClick={() => { setThemeChoice(c); setTheme(c); }}>{c === 'system' ? 'Phone setting' : c === 'light' ? 'Light' : 'Dark'}</button>
          ))}
        </div>
      </div>
      {onClockOut && confirming === null && (
        <button className="btn ghost" style={{ width: '100%', marginTop: 12 }} onClick={onClockOut}>Clock out</button>
      )}
      {confirming !== null ? (
        <div className="card" style={{ marginTop: 12 }}>
          <div style={{ fontWeight: 600, color: 'var(--bad-ink)' }}>{confirming === 1 ? '1 update has' : `${confirming} updates have`} not been sent yet.</div>
          <div className="small muted">Signing out now deletes them from this phone. Get signal first if you can.</div>
          <div className="actions">
            <button className="btn ghost" onClick={() => setConfirming(null)}>Keep them</button>
            <button className="btn dark" onClick={() => void signOut(true)}>Sign out anyway</button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button className="btn ghost" onClick={onClose}>Close</button>
          <button className="btn dark" onClick={() => void signOut()}>{state.mode === 'demo' ? 'Leave demo' : 'Sign out'}</button>
        </div>
      )}
    </Sheet>
  );
}
