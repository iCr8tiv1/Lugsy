import { useState } from 'react';
import { Mark } from '../components/icons';

type Mode = 'sign_in' | 'sign_up' | 'check_email';

export function SignIn({
  liveAvailable,
  onSignIn,
  onSignUp,
  onDemo,
  problem,
}: {
  liveAvailable: boolean;
  onSignIn: (email: string, password: string) => Promise<string | null>;
  /** Null when signed in; 'check_email' when the account waits for its email to be confirmed; else a message. */
  onSignUp: (email: string, password: string) => Promise<string | null | 'check_email'>;
  onDemo: () => void;
  problem: string | null;
}) {
  const [mode, setMode] = useState<Mode>('sign_in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(problem);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    if (mode === 'sign_up') {
      if (password.length < 8) {
        setBusy(false);
        return setError('Choose a password of at least 8 characters.');
      }
      const r = await onSignUp(email.trim(), password);
      if (r === 'check_email') setMode('check_email');
      else setError(r);
    } else {
      setError(await onSignIn(email.trim(), password));
    }
    setBusy(false);
  }

  const switchTo = (m: Mode) => {
    setMode(m);
    setError(null);
  };

  return (
    <div className="app">
      <main className="signin">
        <div className="brand"><Mark /><span className="wordmark">LUGSY</span></div>
        {mode === 'check_email' ? (
          <>
            <h1 className="h" style={{ fontSize: 26, marginTop: 24 }}>Check your email</h1>
            <p className="muted" style={{ margin: 0 }}>We sent a link to {email}. Open it to confirm your address, then come back and sign in.</p>
            <button className="btn primary" style={{ marginTop: 20 }} onClick={() => switchTo('sign_in')}>Sign in</button>
          </>
        ) : (
          <>
            <h1 className="h" style={{ fontSize: 26, marginTop: 24 }}>{mode === 'sign_up' ? 'Create your account' : 'Technician sign-in'}</h1>
            <p className="muted" style={{ margin: 0 }}>
              {mode === 'sign_up' ? 'Use the email address your company invited.' : 'Your route, jobs and checklists. Keeps working without signal.'}
            </p>
            {liveAvailable ? (
              <form onSubmit={submit}>
                <label className="field"><span>Email</span><input className="input" type="email" autoComplete="username" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
                <label className="field">
                  <span>Password</span>
                  <input className="input" type="password" autoComplete={mode === 'sign_up' ? 'new-password' : 'current-password'} required minLength={mode === 'sign_up' ? 8 : undefined} value={password} onChange={(e) => setPassword(e.target.value)} />
                </label>
                {error && <div className="error" role="alert">{error}</div>}
                <button className="btn primary" style={{ width: '100%', marginTop: 20 }} disabled={busy}>
                  {busy ? 'One moment…' : mode === 'sign_up' ? 'Create account' : 'Sign in'}
                </button>
                <button type="button" className="btn ghost" style={{ width: '100%', marginTop: 10 }} onClick={() => switchTo(mode === 'sign_up' ? 'sign_in' : 'sign_up')}>
                  {mode === 'sign_up' ? 'I already have an account' : 'Invited? Create your account'}
                </button>
              </form>
            ) : (
              <p className="small muted" style={{ marginTop: 16 }}>This preview is not connected to a LUGSY account yet.</p>
            )}
          </>
        )}
        <div className="divider">or</div>
        <button className="btn ghost" onClick={onDemo}>Try the demo</button>
        <p className="small muted" style={{ textAlign: 'center', marginTop: 'auto' }}>The demo uses made-up customers and a pretend server on this phone.</p>
      </main>
    </div>
  );
}
