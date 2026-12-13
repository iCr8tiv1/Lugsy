import { useState } from 'react';
import { Mark } from '../components/icons';

export function SignIn({ liveAvailable, onSignIn, onDemo, problem }: { liveAvailable: boolean; onSignIn: (email: string, password: string) => Promise<string | null>; onDemo: () => void; problem: string | null }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(problem);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(await onSignIn(email.trim(), password));
    setBusy(false);
  }

  return (
    <div className="app">
      <div className="signin">
        <div className="brand"><Mark /><span className="wordmark">LUGSY</span></div>
        <h1 className="h" style={{ fontSize: 26, marginTop: 24 }}>Technician sign-in</h1>
        <p className="muted" style={{ margin: 0 }}>Your route, jobs and checklists. Keeps working without signal.</p>
        {liveAvailable ? (
          <form onSubmit={submit}>
            <label className="field"><span>Email</span><input className="input" type="email" autoComplete="username" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label className="field"><span>Password</span><input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn primary" style={{ width: '100%', marginTop: 20 }} disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          </form>
        ) : (
          <p className="small muted" style={{ marginTop: 16 }}>This preview is not connected to a LUGSY account yet.</p>
        )}
        <div className="divider">or</div>
        <button className="btn ghost" onClick={onDemo}>Try the demo</button>
        <p className="small muted" style={{ textAlign: 'center', marginTop: 'auto' }}>The demo uses made-up customers and a pretend server on this phone.</p>
      </div>
    </div>
  );
}
