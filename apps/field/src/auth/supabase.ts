import { AuthError, type AuthClient, type AuthSession } from './auth';

/**
 * Supabase Auth over its REST API (no SDK: a dozen lines, nothing to keep up to date). The
 * publishable key is meant to be in client apps; it grants nothing without a signed-in user and
 * row-level security.
 */
export function supabaseAuth(o: { url: string; publishableKey: string; storageKey?: string }): AuthClient {
  const storageKey = o.storageKey ?? 'lugsy.field.auth';
  let session: AuthSession | null = read();
  let refreshing: Promise<AuthSession | null> | null = null;

  function read(): AuthSession | null {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? (JSON.parse(raw) as AuthSession) : null;
    } catch {
      return null;
    }
  }
  function write(s: AuthSession | null) {
    session = s;
    try {
      if (s) localStorage.setItem(storageKey, JSON.stringify(s));
      else localStorage.removeItem(storageKey);
    } catch {
      // Private browsing: the session lasts until the page closes.
    }
  }

  async function grant(type: 'password' | 'refresh_token', body: Record<string, string>): Promise<AuthSession> {
    let res: Response;
    try {
      res = await fetch(`${o.url}/auth/v1/token?grant_type=${type}`, {
        method: 'POST',
        headers: { apikey: o.publishableKey, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new AuthError('No connection. Try again when you have signal.', 'network');
    }
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_at?: number;
      expires_in?: number;
      user?: { id: string; email?: string };
      error_description?: string;
      msg?: string;
    };
    if (!res.ok || !data.access_token || !data.refresh_token || !data.user) {
      if (res.status === 400 || res.status === 401) throw new AuthError('That email and password do not match.', 'invalid');
      throw new AuthError(data.error_description ?? data.msg ?? `Sign-in failed (${res.status})`, 'other');
    }
    const s: AuthSession = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_at ?? Math.floor(Date.now() / 1000) + (data.expires_in ?? 3600),
      userId: data.user.id,
      email: data.user.email ?? null,
    };
    write(s);
    return s;
  }

  async function signUp(email: string, password: string): Promise<{ session: AuthSession | null }> {
    let res: Response;
    try {
      res = await fetch(`${o.url}/auth/v1/signup`, {
        method: 'POST',
        headers: { apikey: o.publishableKey, 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
    } catch {
      throw new AuthError('No connection. Try again when you have signal.', 'network');
    }
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_at?: number; expires_in?: number; user?: { id: string; email?: string }; msg?: string; error_description?: string };
    if (!res.ok) {
      const message = data.msg ?? data.error_description ?? '';
      if (/password/i.test(message)) throw new AuthError('Choose a longer password (at least 8 characters).', 'invalid');
      if (res.status === 422 || /registered|exists/i.test(message)) throw new AuthError('That email already has an account. Sign in instead.', 'invalid');
      throw new AuthError(message || `Could not create the account (${res.status})`, 'other');
    }
    // With email confirmation on, no session comes back until the link in the email is opened.
    if (!data.access_token || !data.refresh_token || !data.user) return { session: null };
    const s: AuthSession = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_at ?? Math.floor(Date.now() / 1000) + (data.expires_in ?? 3600),
      userId: data.user.id,
      email: data.user.email ?? null,
    };
    write(s);
    return { session: s };
  }

  return {
    current: () => session,
    signIn: (email, password) => grant('password', { email, password }),
    signUp,
    async token() {
      if (!session) return undefined;
      if (session.expiresAt - 60 > Date.now() / 1000) return session.accessToken;
      refreshing ??= grant('refresh_token', { refresh_token: session.refreshToken })
        .catch((e: unknown) => {
          // A refused refresh means signed out; no signal keeps the old token (the API answers 401 later).
          if (e instanceof AuthError && e.kind === 'invalid') write(null);
          return session;
        })
        .finally(() => {
          refreshing = null;
        });
      return (await refreshing)?.accessToken;
    },
    async signOut() {
      const s = session;
      write(null);
      if (s) {
        await fetch(`${o.url}/auth/v1/logout`, { method: 'POST', headers: { apikey: o.publishableKey, authorization: `Bearer ${s.accessToken}` } }).catch(() => undefined);
      }
    },
  };
}
