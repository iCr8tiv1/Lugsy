import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Me, MyOrganization } from '@lugsy/contracts';
import { AuthError, supabaseAuth, type AuthClient } from '@lugsy/identity/browser';
import { createClient, type LugsyClient } from '@lugsy/sdk';
import { Ctx, problemText, Toasts, useLoad, type ConsoleContext } from './components/ui';
import { createDemoClient } from './demo';
import { Customers } from './screens/Customers';
import { Fleet } from './screens/Fleet';
import { Jobs } from './screens/Jobs';
import { Settings } from './screens/Settings';
import { Studio } from './screens/Studio';
import { Supply } from './screens/Supply';
import { Team } from './screens/Team';
import { Today } from './screens/Today';

/*
 * The office console (ADR 0029). Signs in like the technician app, picks the organization, and shows
 * only what the person's role allows. It is behind the `console` feature flag: an organization
 * without it sees a short note instead of half-finished screens.
 */

const env = import.meta.env;
const apiUrl = env.VITE_LUGSY_API_URL as string | undefined;
const authUrl = env.VITE_LUGSY_AUTH_URL as string | undefined;
const authKey = env.VITE_LUGSY_AUTH_PUBLISHABLE_KEY as string | undefined;
const auth: AuthClient | null = apiUrl && authUrl && authKey ? supabaseAuth({ url: authUrl, publishableKey: authKey, storageKey: 'lugsy.console.auth' }) : null;
const ORG_KEY = 'lugsy.console.org';

const SCREENS = [
  { id: 'today', label: 'Today', permission: 'dispatch.view', render: () => <Today /> },
  { id: 'jobs', label: 'Jobs', permission: 'jobs.read', render: () => <Jobs /> },
  { id: 'customers', label: 'Customers', permission: 'customers.read', render: () => <Customers /> },
  { id: 'team', label: 'Team', permission: 'members.manage', render: () => <Team /> },
  { id: 'fleet', label: 'Vans and shifts', permission: 'dispatch.view', render: () => <Fleet /> },
  { id: 'tires', label: 'Tires', permission: 'supply.read', render: () => <Supply /> },
  { id: 'studio', label: 'Prices', permission: 'pricing.preview', render: () => <Studio /> },
  { id: 'settings', label: 'Settings', permission: 'org.manage', render: () => <Settings /> },
] as const;

const localToday = () => new Intl.DateTimeFormat('en-CA').format(new Date());

type Session = { client: LugsyClient; me: Me; demo: boolean };

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [booting, setBooting] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const start = useCallback(async (demo: boolean): Promise<string | null> => {
    const client = demo ? createDemoClient({ today: localToday(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) : createClient({ baseUrl: apiUrl!, getToken: () => auth!.token() });
    try {
      const me = await client.call('getMe', {});
      setSession({ client, me, demo });
      return null;
    } catch (e) {
      if (!demo) await auth?.signOut();
      return problemText(e);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      if (auth?.current()) setProblem(await start(false));
      setBooting(false);
    })();
  }, [start]);

  if (booting) return <main className="signin"><span className="spin" aria-label="Loading" /></main>;
  if (!session) return <SignIn problem={problem} onSignIn={async (email, password) => {
    try {
      await auth!.signIn(email, password);
    } catch (e) {
      return e instanceof AuthError ? e.message : 'Sign-in failed.';
    }
    return start(false);
  }} onDemo={() => void start(true).then(setProblem)} />;
  return <Signed session={session} onSignOut={() => {
    if (!session.demo) void auth?.signOut();
    setSession(null);
  }} />;
}

function Signed({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const orgs = session.me.organizations;
  const [orgId, setOrgId] = useState(() => orgs.find((o) => o.id === localStorage.getItem(ORG_KEY))?.id ?? orgs[0]?.id ?? '');
  const org = orgs.find((o) => o.id === orgId) ?? null;
  const client = useMemo(() => (org ? session.client.withOrg(org.id) : session.client), [org, session.client]);
  const access = useLoad(() => (org ? client.call('getMyAccess', {}) : Promise.resolve(null)), [org?.id]);
  const [screen, setScreen] = useState(() => location.hash.replace('#', '') || 'today');
  useEffect(() => {
    const on = () => setScreen(location.hash.replace('#', '') || 'today');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    if (org) localStorage.setItem(ORG_KEY, org.id);
  }, [org]);

  if (!org) return <Note title="You are not part of a company yet" onSignOut={onSignOut}>Accept your invitation in the technician app, or ask your office to invite this email.</Note>;
  if (!org.flags.includes('console')) return <Note title="The console is not switched on for your company yet" onSignOut={onSignOut} orgs={orgs} org={org} onOrg={setOrgId}>LUGSY is rolling the console out company by company. Your team can keep working in the technician app meanwhile.</Note>;
  if (!access.data) {
    return access.error ? <Note title="Could not load your access" onSignOut={onSignOut}>{access.error}</Note> : <main className="signin"><span className="spin" aria-label="Loading" /></main>;
  }

  const permissions = new Set<string>(access.data.permissions);
  const ctx: ConsoleContext = { client, org, user: { id: session.me.user.id, name: session.me.user.displayName }, demo: session.demo, can: (p) => permissions.has(p) };
  const allowed = SCREENS.filter((s) => permissions.has(s.permission));
  const current = allowed.find((s) => s.id === screen) ?? allowed[0];

  return (
    <Ctx.Provider value={ctx}>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
      <header className="top">
        <div className="brand"><Mark /><b>LUGSY</b><span>Console</span></div>
        <nav className="nav" aria-label="Sections">
          {allowed.map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              aria-current={current?.id === s.id ? 'page' : undefined}
              // On a phone the sections scroll sideways: keep the open one in view.
              ref={current?.id === s.id ? (el) => el?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) : undefined}
            >
              {s.label}
            </a>
          ))}
        </nav>
        <div className="who">
          {orgs.length > 1 ? (
            <select aria-label="Company" value={org.id} onChange={(e) => setOrgId(e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
          ) : <span>{org.name}</span>}
          <button className="btn" onClick={onSignOut}>{session.demo ? 'Leave demo' : 'Sign out'}</button>
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        {session.demo && <div className="page" style={{ paddingBottom: 0 }}><div className="banner">A demo company with made-up customers. Changes last until you reload.</div></div>}
        {current ? <div key={`${org.id}-${current.id}`}>{current.render()}</div> : <Note inside title="Nothing to show for your role" onSignOut={onSignOut}>Your role in {org.name} does not include the console's sections.</Note>}
      </main>
      <Toasts />
    </Ctx.Provider>
  );
}

function Note({ title, children, onSignOut, orgs, org, onOrg, inside }: { title: string; children: React.ReactNode; onSignOut: () => void; orgs?: MyOrganization[]; org?: MyOrganization; onOrg?: (id: string) => void; inside?: boolean }) {
  // Shown alone, it is the page's main content; inside the console it sits in the shell's <main>.
  const Wrap = inside ? 'div' : 'main';
  return (
    <Wrap className="signin">
      <div className="brand" style={{ color: 'var(--navy)' }}><Mark /><b>LUGSY</b></div>
      <h1>{title}</h1>
      <p className="muted">{children}</p>
      {orgs && orgs.length > 1 && org && onOrg && <label className="field">Company<select className="input" value={org.id} onChange={(e) => onOrg(e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
      <button className="btn" onClick={onSignOut}>Sign out</button>
    </Wrap>
  );
}

function SignIn({ problem, onSignIn, onDemo }: { problem: string | null; onSignIn: (email: string, password: string) => Promise<string | null>; onDemo: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(problem);
  const [busy, setBusy] = useState(false);
  return (
    <main className="signin">
      <div className="brand" style={{ color: 'var(--navy)' }}><Mark /><b>LUGSY</b><span style={{ color: 'var(--ink-2)', borderColor: 'var(--line-2)' }}>Console</span></div>
      <h1>Sign in to your office</h1>
      {auth ? (
        <form className="form card" onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(await onSignIn(email.trim(), password));
          setBusy(false);
        }}>
          <label className="field">Email<input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          <label className="field">Password<input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          {error && <p className="error">{error}</p>}
          <button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>
      ) : <p className="muted">This preview is not connected to a LUGSY account.</p>}
      <button className="btn" onClick={onDemo}>Try the demo company</button>
      <p className="muted small">New to LUGSY? Accept your invitation in the technician app first, then sign in here with the same account.</p>
    </main>
  );
}

const Mark = () => (
  <svg width="28" height="26" viewBox="-2 -2 32 29.1" aria-hidden="true"><polygon points="0,12.56 8.2,0 20,0 28,12.56 20,25.1 8.2,25.1" fill="#0750C6" stroke="#0750C6" strokeWidth="3" strokeLinejoin="round" /><polygon points="8.3,7.4 12.6,4.86 12.6,15.5 22.2,15.5 19.6,19.6 8.3,19.6" fill="#FFFFFF" /></svg>
);
