import { useCallback, useEffect, useState } from 'react';
import { createClient, LugsyApiError } from '@lugsy/sdk';
import { fetchUploader } from '@lugsy/field-client';
import type { AuthClient } from './auth/auth';
import { AuthError } from './auth/auth';
import { supabaseAuth } from './auth/supabase';
import { SessionContext, Toasts } from './components/ui';
import { createDemoServer } from './data/demo-server';
import { FieldSession } from './data/session';
import { openStorage } from './lib/idb';
import { Job } from './screens/Job';
import { Invitations } from './screens/Invitations';
import { SignIn } from './screens/SignIn';
import { Today } from './screens/Today';

/*
 * Startup: a saved sign-in starts the live app (even offline, from the phone's copy); otherwise the
 * sign-in screen offers the demo. The build is told where the API and sign-in service are; without
 * them the app is demo-only (ADR 0027).
 */

const env = import.meta.env;
const config = {
  apiUrl: env.VITE_LUGSY_API_URL as string | undefined,
  authUrl: env.VITE_LUGSY_AUTH_URL as string | undefined,
  authKey: env.VITE_LUGSY_AUTH_PUBLISHABLE_KEY as string | undefined,
};
const liveAvailable = !!(config.apiUrl && config.authUrl && config.authKey);
const auth: AuthClient | null = liveAvailable ? supabaseAuth({ url: config.authUrl!, publishableKey: config.authKey! }) : null;

const ME_KEY = 'lugsy.field.me';
const ORG_KEY = 'lugsy.field.org';

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

type Route = { screen: 'today' } | { screen: 'job'; jobId: string };
const readRoute = (): Route => {
  const m = /^#\/job\/([\w-]+)$/.exec(location.hash);
  return m ? { screen: 'job', jobId: m[1]! } : { screen: 'today' };
};

export function App() {
  const [session, setSession] = useState<FieldSession | null>(null);
  const [booting, setBooting] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [route, setRoute] = useState<Route>(readRoute);
  /** Signed in but not part of a company yet: their invitations are shown. */
  const [joining, setJoining] = useState<{ client: ReturnType<typeof createClient>; email: string | null } | null>(null);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const signedOut = useCallback(() => {
    localStorage.removeItem(ME_KEY);
    location.hash = '';
    setSession(null);
  }, []);

  const startDemo = useCallback(async () => {
    const demo = createDemoServer({ today: localToday(), timeZone: localZone() });
    // The demo starts fresh every time: its pretend server lives only as long as the page.
    await (await openStorage('demo')).storage.destroy();
    const { storage } = await openStorage('demo');
    const me = await demo.client.call('getMe', {});
    const s = new FieldSession({
      mode: 'demo', client: demo.client, storage, upload: demo.upload, me, orgId: me.organizations[0]!.id, today: localToday,
      onSignedOut: signedOut, setDemoOffline: demo.setOffline,
    });
    setSession(s);
    await s.start();
  }, [signedOut]);

  const startLive = useCallback(async (): Promise<string | null> => {
    const current = auth?.current();
    if (!auth || !current) return 'Sign in to continue.';
    const client = createClient({ baseUrl: config.apiUrl!, getToken: () => auth.token() });
    let me: Awaited<ReturnType<typeof client.call<'getMe'>>> | null = null;
    try {
      me = await client.call('getMe', {});
      localStorage.setItem(ME_KEY, JSON.stringify(me));
    } catch (e) {
      if (e instanceof LugsyApiError && e.status === 401) {
        await auth.signOut();
        return 'Your sign-in has expired. Sign in again.';
      }
      if (e instanceof LugsyApiError && e.code === 'auth.no_profile') return 'This sign-in is not set up for LUGSY yet. Ask your office to invite you.';
      // No signal: carry on with what this phone already knows.
      const saved = localStorage.getItem(ME_KEY);
      me = saved ? JSON.parse(saved) : null;
      if (!me) return 'No connection. Sign in when you have signal.';
    }
    if (!me) return 'No connection. Sign in when you have signal.';
    if (me.organizations.length === 0) {
      setJoining({ client, email: me.user.email });
      return null;
    }
    setJoining(null);
    const orgId = me.organizations.find((o) => o.id === localStorage.getItem(ORG_KEY))?.id ?? me.organizations[0]!.id;
    localStorage.setItem(ORG_KEY, orgId);
    const { storage, durable } = await openStorage(current.userId);
    const s = new FieldSession({
      mode: 'live', client, storage, upload: fetchUploader, me, orgId, today: localToday,
      onSignedOut: () => {
        void auth.signOut();
        signedOut();
      },
      geolocation: navigator.geolocation,
    });
    setSession(s);
    await s.start();
    // Without lasting storage, unsent work would be lost if the app closed: say so up front.
    if (!durable) s.setNotice('This browser will not keep unsent work if the app closes. Use your phone\'s normal browser, not private mode.');
    return null;
  }, [signedOut]);

  useEffect(() => {
    void (async () => {
      if (auth?.current()) setProblem(await startLive());
      setBooting(false);
    })();
  }, [startLive]);

  useEffect(() => () => session?.stopAll(), [session]);

  async function signUp(email: string, password: string): Promise<string | null | 'check_email'> {
    try {
      const r = await auth!.signUp(email, password);
      if (!r.session) return 'check_email';
    } catch (e) {
      return e instanceof AuthError ? e.message : 'Could not create the account. Try again.';
    }
    return startLive();
  }

  async function signIn(email: string, password: string): Promise<string | null> {
    try {
      await auth!.signIn(email, password);
    } catch (e) {
      return e instanceof AuthError ? e.message : 'Sign-in failed. Try again.';
    }
    return startLive();
  }

  if (booting) return <div className="app"><div className="empty"><span className="spinner" /></div></div>;
  if (!session && joining) {
    return (
      <Invitations
        client={joining.client}
        email={joining.email}
        onJoined={() => void startLive().then(setProblem)}
        onSignOut={() => {
          void auth?.signOut();
          setJoining(null);
        }}
      />
    );
  }
  if (!session) return <SignIn liveAvailable={liveAvailable} onSignIn={signIn} onSignUp={signUp} onDemo={() => void startDemo()} problem={problem} />;

  const openJob = (jobId: string) => {
    location.hash = `#/job/${jobId}`;
    scrollTo({ top: 0 });
  };
  const back = () => {
    if (history.length > 1 && route.screen === 'job') history.back();
    else location.hash = '';
  };

  return (
    <SessionContext.Provider value={session}>
      {route.screen === 'job' ? <Job key={route.jobId} jobId={route.jobId} back={back} openJob={openJob} /> : <Today openJob={openJob} />}
      <Toasts />
    </SessionContext.Provider>
  );
}
