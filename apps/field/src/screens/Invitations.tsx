import { useCallback, useEffect, useState } from 'react';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';
import { Mark } from '../components/icons';

type Invitation = { id: string; organization: { id: string; name: string }; roleKeys: string[]; expiresAt: string };
type State = { kind: 'loading' } | { kind: 'unverified' } | { kind: 'list'; items: Invitation[] } | { kind: 'offline' };

const roleName = (key: string) => key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * Shown to someone signed in who is not part of a company yet: the invitations sent to their verified
 * email, to accept or decline (ADR 0022, 0028).
 */
export function Invitations({ client, email, onJoined, onSignOut }: { client: LugsyClient; email: string | null; onJoined: () => void; onSignOut: () => void }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const r = await client.call('listMyInvitations', {});
      setState(r.emailVerified ? { kind: 'list', items: r.items } : { kind: 'unverified' });
    } catch {
      setState({ kind: 'offline' });
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  async function answer(inv: Invitation, accept: boolean) {
    setBusy(inv.id);
    setError(null);
    try {
      if (accept) {
        await client.call('acceptInvitation', { params: { invitationId: inv.id } });
        onJoined();
        return;
      }
      await client.call('declineInvitation', { params: { invitationId: inv.id } });
      await load();
    } catch (e) {
      setError(e instanceof LugsyApiError ? (e.problem?.title ?? 'That did not work. Try again.') : 'No connection. Try again when you have signal.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="app">
      <main className="signin">
        <div className="brand"><Mark /><span className="wordmark">LUGSY</span></div>
        <h1 className="h" style={{ fontSize: 26, marginTop: 24 }}>Join your company</h1>
        {state.kind === 'loading' && <p className="muted"><span className="spinner" /> Looking for your invitations…</p>}
        {state.kind === 'offline' && (
          <>
            <p className="muted" style={{ margin: 0 }}>No connection. Try again when you have signal.</p>
            <button className="btn primary" onClick={() => void load()}>Try again</button>
          </>
        )}
        {state.kind === 'unverified' && (
          <>
            <p className="muted" style={{ margin: 0 }}>Confirm your email address first: open the link we sent to {email ?? 'your inbox'}, then check again.</p>
            <button className="btn primary" onClick={() => void load()}>I've confirmed it</button>
          </>
        )}
        {state.kind === 'list' && state.items.length === 0 && (
          <>
            <p className="muted" style={{ margin: 0 }}>There are no invitations for {email ?? 'this email'}. Ask your office to invite this address, then check again.</p>
            <button className="btn primary" onClick={() => void load()}>Check again</button>
          </>
        )}
        {state.kind === 'list' &&
          state.items.map((inv) => (
            <div className="card" key={inv.id}>
              <div className="h" style={{ fontSize: 18 }}>{inv.organization.name}</div>
              <div className="small muted">As {inv.roleKeys.map(roleName).join(', ')} · open until {new Date(inv.expiresAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}</div>
              <div className="actions" style={{ display: 'flex', gap: 10, marginTop: 14 }}>
                <button className="btn ghost" disabled={busy !== null} onClick={() => void answer(inv, false)}>Decline</button>
                <button className="btn primary" disabled={busy !== null} onClick={() => void answer(inv, true)}>{busy === inv.id ? 'Joining…' : 'Join'}</button>
              </div>
            </div>
          ))}
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn ghost" style={{ marginTop: 'auto' }} onClick={onSignOut}>Sign out</button>
      </main>
    </div>
  );
}
