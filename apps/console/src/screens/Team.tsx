import { useState } from 'react';
import { Loading, roleName, toast, useConsole, useLoad, useSave } from '../components/ui';

/** The people in the company and the invitations waiting for an answer. */
export function Team() {
  const { client, can } = useConsole();
  const members = useLoad(() => client.call('listMembers', {}).then((r) => r.items), []);
  const invitations = useLoad(() => (can('members.manage') ? client.call('listInvitations', {}).then((r) => r.items) : Promise.resolve([])), []);
  const roles = useLoad(() => client.call('listRoles', {}).then((r) => r.items), []);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('technician');
  const invite = useSave('createInvitation');
  const revoke = useSave('revokeInvitation');

  return (
    <div className="page">
      <h1>Team</h1>
      <div className="cols">
        <section className="main">
          <h2>People</h2>
          <Loading state={members}>
            {() => (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Team members">
                <table>
                  <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th></tr></thead>
                  <tbody>
                    {members.data!.map((m) => (
                      <tr key={m.userId}>
                        <td>{m.name}</td>
                        <td>{m.email ?? '—'}</td>
                        <td>{m.roleKeys.map(roleName).join(', ')}</td>
                        <td>{m.status === 'active' ? <span className="badge ok">Active</span> : <span className="badge">{m.status}</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Loading>
        </section>
        {can('members.manage') && (
          <section className="side">
            <h2>Invite someone</h2>
            <form className="form card" onSubmit={async (e) => {
              e.preventDefault();
              if (await invite.run({ body: { email: email.trim(), roleKeys: [role] } })) {
                toast(`Invitation sent to ${email.trim()}.`);
                setEmail('');
                invitations.reload();
              }
            }}>
              <label className="field">Email<input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
              <label className="field">Role
                <select className="input" value={role} onChange={(e) => setRole(e.target.value)}>
                  {(roles.data ?? []).map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}
                  {!roles.data && <option value="technician">Technician</option>}
                </select>
              </label>
              <p className="muted small" style={{ margin: 0 }}>They get an email, create an account with this address and accept.</p>
              {invite.error && <p className="error">{invite.error}</p>}
              <div className="row"><button className="btn primary" disabled={invite.busy}>Send invitation</button></div>
            </form>
            <h2>Invitations</h2>
            <Loading state={invitations}>
              {() => {
                const open = invitations.data!.filter((i) => i.status === 'pending');
                const past = invitations.data!.filter((i) => i.status !== 'pending').slice(0, 10);
                return (
                  <div className="card">
                    {open.length === 0 && <p className="muted small" style={{ margin: 0 }}>No invitations waiting.</p>}
                    {open.map((i) => (
                      <div key={i.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
                        <span>{i.email} <span className="muted small">· {i.roleKeys.map(roleName).join(', ')} · {i.expired ? 'expired' : `until ${new Date(i.expiresAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}`}</span></span>
                        <button className="btn danger" disabled={revoke.busy} onClick={async () => {
                          if (await revoke.run({ params: { invitationId: i.id } })) {
                            toast('Invitation withdrawn.');
                            invitations.reload();
                          }
                        }}>Withdraw</button>
                      </div>
                    ))}
                    {past.length > 0 && <p className="muted small" style={{ marginBottom: 0 }}>Recent: {past.map((i) => `${i.email} (${i.status})`).join(', ')}</p>}
                    {revoke.error && <p className="error">{revoke.error}</p>}
                  </div>
                );
              }}
            </Loading>
          </section>
        )}
      </div>
    </div>
  );
}
