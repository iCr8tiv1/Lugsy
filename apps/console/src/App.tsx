import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Me, MyOrganization } from '@lugsy/contracts';
import { AuthError, supabaseAuth, type AuthClient } from '@lugsy/identity/browser';
import { createClient, type LugsyClient } from '@lugsy/sdk';
import { currentTheme, nextChoice, onThemeChange, setThemeChoice, themeChoice, type ThemeChoice } from '@lugsy/design/theme';
import { CommandBar, useShortcuts, type Command } from './components/CommandBar';
import { Hex, IconAuto, IconCustomers, IconJobs, IconKeyboard, IconMenu, IconMoon, IconOut, IconPlus, IconPrices, IconSearch, IconSettings, IconSun, IconTeam, IconTire, IconToday, IconVan, Mark } from './components/icons';
import { Ctx, go, problemText, Toasts, useLoad, useRoute, type ConsoleContext } from './components/ui';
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
  { id: 'today', label: 'Today', key: 't', icon: <IconToday />, permission: 'dispatch.view', render: () => <Today /> },
  { id: 'jobs', label: 'Jobs', key: 'j', icon: <IconJobs />, permission: 'jobs.read', render: () => <Jobs /> },
  { id: 'customers', label: 'Customers', key: 'c', icon: <IconCustomers />, permission: 'customers.read', render: () => <Customers /> },
  { id: 'fleet', label: 'Vans and shifts', key: 'v', icon: <IconVan />, permission: 'dispatch.view', render: () => <Fleet /> },
  { id: 'tires', label: 'Tires', key: 'r', icon: <IconTire />, permission: 'supply.read', render: () => <Supply /> },
  { id: 'studio', label: 'Prices', key: 'p', icon: <IconPrices />, permission: 'pricing.preview', render: () => <Studio /> },
  { id: 'team', label: 'Team', key: 'm', icon: <IconTeam />, permission: 'members.manage', render: () => <Team /> },
  { id: 'settings', label: 'Settings', key: 's', icon: <IconSettings />, permission: 'org.manage', render: () => <Settings /> },
] as const;

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const THEME_LABEL: Record<ThemeChoice, string> = { system: 'Match this device', light: 'Light', dark: 'Dark' };
const THEME_ICON: Record<ThemeChoice, ReactNode> = { system: <IconAuto />, light: <IconSun />, dark: <IconMoon /> };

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

  if (booting) return <main className="signin boot"><Mark size={36} /><span className="spin" aria-label="Loading" /></main>;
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
  const [orgId, setOrgId] = useState(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem(ORG_KEY); } catch { /* private mode */ }
    return orgs.find((o) => o.id === saved)?.id ?? orgs[0]?.id ?? '';
  });
  const org = orgs.find((o) => o.id === orgId) ?? null;
  const client = useMemo(() => (org ? session.client.withOrg(org.id) : session.client), [org, session.client]);
  const access = useLoad(() => (org ? client.call('getMyAccess', {}) : Promise.resolve(null)), [org?.id]);
  const route = useRoute();
  const [drawer, setDrawer] = useState(false);
  const [bar, setBar] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>(themeChoice());
  useEffect(() => onThemeChange((_t, choice) => setTheme(choice)), []);
  useEffect(() => {
    if (!org) return;
    try { localStorage.setItem(ORG_KEY, org.id); } catch { /* private mode */ }
  }, [org]);
  // Moving to another section closes the phone drawer.
  useEffect(() => setDrawer(false), [route.screen]);
  // The phone drawer behaves like a dialog: focus goes in when it opens, Esc closes it, and focus returns
  // to the menu button. When closed it is visibility: hidden, so its links are out of the tab order.
  const menuBtn = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (drawer) {
      wasOpen.current = true;
      sidebar.current?.querySelector<HTMLElement>('a[aria-current], a, button')?.focus();
      const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false); };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }
    if (wasOpen.current) { wasOpen.current = false; menuBtn.current?.focus(); }
    return undefined;
  }, [drawer]);

  const permissions = new Set<string>(access.data?.permissions ?? []);
  const allowed = SCREENS.filter((s) => permissions.has(s.permission));
  const current = allowed.find((s) => s.id === route.screen) ?? allowed[0];
  const canBook = permissions.has('jobs.book');

  const commands: Command[] = useMemo(() => [
    ...allowed.map((s): Command => ({ id: `go-${s.id}`, label: s.label, group: 'Go to', icon: s.icon, hint: `G ${s.key.toUpperCase()}`, run: () => go(s.id) })),
    ...(canBook ? [{ id: 'new-job', label: 'New job', group: 'Actions' as const, icon: <IconPlus />, hint: 'N', keywords: 'book phone booking create', run: () => go('jobs', 'new') }] : []),
    ...(permissions.has('customers.manage') ? [{ id: 'new-customer', label: 'Add customer', group: 'Actions' as const, icon: <IconPlus />, keywords: 'create new', run: () => go('customers', 'new') }] : []),
    ...(['system', 'light', 'dark'] as const).map((c): Command => ({ id: `theme-${c}`, label: `Theme: ${THEME_LABEL[c]}`, group: 'Appearance', icon: THEME_ICON[c], hint: c === theme ? 'Current' : undefined, keywords: 'dark light mode appearance colour color', run: () => setThemeChoice(c) })),
    { id: 'sign-out', label: session.demo ? 'Leave the demo' : 'Sign out', group: 'Actions', icon: <IconOut />, keywords: 'log out exit', run: onSignOut },
  ], [allowed.map((s) => s.id).join(), canBook, theme, session.demo]);

  useShortcuts({
    onOpenBar: () => setBar(true),
    single: canBook ? { n: () => go('jobs', 'new') } : {},
    afterG: Object.fromEntries(allowed.map((s) => [s.key, () => go(s.id)])),
  });

  if (!org) return <Note title="You are not part of a company yet" onSignOut={onSignOut}>Accept your invitation in the technician app, or ask your office to invite this email.</Note>;
  if (!org.flags.includes('console')) return <Note title="The console is not switched on for your company yet" onSignOut={onSignOut} orgs={orgs} org={org} onOrg={setOrgId}>LUGSY is rolling the console out company by company. Your team can keep working in the technician app meanwhile.</Note>;
  if (!access.data) {
    return access.error ? <Note title="Could not load your access" onSignOut={onSignOut}>{access.error}</Note> : <main className="signin boot"><Mark size={36} /><span className="spin" aria-label="Loading" /></main>;
  }

  const ctx: ConsoleContext = { client, org, user: { id: session.me.user.id, name: session.me.user.displayName }, demo: session.demo, can: (p) => permissions.has(p) };
  const initials = session.me.user.displayName.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

  return (
    <Ctx.Provider value={ctx}>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
      <div className={`shell${drawer ? ' drawer-open' : ''}`}>
        <aside className="sidebar" aria-label="Console" ref={sidebar}>
          <div className="side-brand"><Mark /><b>LUGSY</b></div>
          {orgs.length > 1 ? (
            <label className="org-pick"><span className="sr">Company</span><select value={org.id} onChange={(e) => setOrgId(e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
          ) : <div className="org-name" title={org.name}>{org.name}</div>}
          {canBook && <button className="btn primary side-new" onClick={() => go('jobs', 'new')}><IconPlus />New job<kbd>N</kbd></button>}
          <nav className="side-nav" aria-label="Sections">
            {allowed.map((s) => (
              <a key={s.id} href={`#${s.id}`} aria-current={current?.id === s.id ? 'page' : undefined} title={`${s.label} (G then ${s.key.toUpperCase()})`}>
                {s.icon}<span>{s.label}</span>{current?.id === s.id && <Hex className="here" size={8} />}
              </a>
            ))}
          </nav>
          <div className="side-foot">
            <button className="side-btn" onClick={() => setThemeChoice(nextChoice(theme))} aria-label={`Theme: ${THEME_LABEL[theme]}. Change theme`} title="Change theme">{THEME_ICON[theme]}<span>{THEME_LABEL[theme]}</span></button>
            <div className="side-user"><span className="avatar" aria-hidden="true">{initials}</span><span className="who-name">{session.me.user.displayName}</span><button className="side-btn icon" onClick={onSignOut} aria-label={session.demo ? 'Leave the demo' : 'Sign out'} title={session.demo ? 'Leave the demo' : 'Sign out'}><IconOut /></button></div>
          </div>
        </aside>
        <div className="drawer-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />
        <div className="workspace">
          <header className="topbar">
            <button ref={menuBtn} className="btn icon ghost menu-btn" onClick={() => setDrawer(true)} aria-label="Open menu" aria-expanded={drawer}><IconMenu /></button>
            <span className="top-title">{current?.label}</span>
            <button className="search-btn" onClick={() => setBar(true)} aria-label="Search and jump (command bar)">
              <IconSearch /><span>Search or jump to…</span><kbd>{isMac ? '⌘' : 'Ctrl'} K</kbd>
            </button>
            <button className="btn icon ghost theme-top" onClick={() => setThemeChoice(currentTheme() === 'dark' ? 'light' : 'dark')} aria-label="Switch light or dark">{currentTheme() === 'dark' ? <IconSun /> : <IconMoon />}</button>
            <button className="btn icon ghost keys-btn" onClick={() => setBar(true)} aria-label="Keyboard shortcuts" title="Shortcuts: ⌘K or / opens the command bar, N books a job, G then a letter jumps to a section"><IconKeyboard /></button>
          </header>
          <main id="main" tabIndex={-1}>
            {session.demo && <div className="page demo-note"><div className="banner">You are in a demo company with made-up customers. Changes last until you reload.</div></div>}
            {current ? <div className="screen" key={`${org.id}-${current.id}`}>{current.render()}</div> : <Note inside title="Nothing to show for your role" onSignOut={onSignOut}>Your role in {org.name} does not include the console's sections.</Note>}
          </main>
        </div>
      </div>
      {bar && <CommandBar commands={commands} onClose={() => setBar(false)} onCustomer={(c) => go('customers', c.id)} />}
      <Toasts />
    </Ctx.Provider>
  );
}

function Note({ title, children, onSignOut, orgs, org, onOrg, inside }: { title: string; children: React.ReactNode; onSignOut: () => void; orgs?: MyOrganization[]; org?: MyOrganization; onOrg?: (id: string) => void; inside?: boolean }) {
  // Shown alone, it is the page's main content; inside the console it sits in the shell's <main>.
  const Wrap = inside ? 'div' : 'main';
  return (
    <Wrap className="signin">
      <div className="brand"><Mark /><b>LUGSY</b></div>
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
      <div className="brand"><Mark /><b>LUGSY</b><span>Console</span></div>
      <h1>Sign in to your office</h1>
      <p className="muted">Dispatch, jobs, tires and prices for your whole team.</p>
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
      <div className="or"><span>or</span></div>
      <button className="btn" onClick={onDemo}>Try the demo company</button>
      <p className="muted small">New to LUGSY? Accept your invitation in the technician app first, then sign in here with the same account.</p>
    </main>
  );
}
