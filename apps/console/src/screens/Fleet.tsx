import { useState } from 'react';
import { Loading, toast, todayIn, useConsole, useLoad, useSave } from '../components/ui';
import { zonedToUtc } from './JobPanel';

/** Vans and the week's shifts: who drives what, when. */
export function Fleet() {
  const { client, org, can } = useConsole();
  const [weekOf, setWeekOf] = useState(todayIn(org.timeZone));
  const from = zonedToUtc(`${weekOf}T00:00`, org.timeZone);
  const to = new Date(Date.parse(from) + 7 * 86_400_000).toISOString();
  const vans = useLoad(() => client.call('listVans', {}).then((r) => r.items), []);
  const shifts = useLoad(() => client.call('listShifts', { query: { from, to } }).then((r) => r.items), [from]);
  const technicians = useLoad(() => client.call('listTechnicians', {}).then((r) => r.items), []);
  const [adding, setAdding] = useState<null | 'van' | 'shift'>(null);

  const nameOf = (userId: string) => technicians.data?.find((m) => m.userId === userId)?.name ?? 'Someone';
  const vanOf = (vanId: string | null) => (vanId ? (vans.data?.find((v) => v.id === vanId)?.name ?? 'A van') : 'No van');
  const fmt = (iso: string) => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: org.timeZone }).format(new Date(iso));

  return (
    <div className="page">
      <div className="head">
        <h1>Vans and shifts</h1>
        <div className="row">
          {can('vans.manage') && <button className="btn" onClick={() => setAdding('van')}>Add van</button>}
          {can('dispatch.manage') && <button className="btn primary" onClick={() => setAdding('shift')}>Add shift</button>}
        </div>
      </div>
      {adding === 'van' && <NewVan onDone={() => { setAdding(null); vans.reload(); }} onCancel={() => setAdding(null)} />}
      {adding === 'shift' && <NewShift people={technicians.data ?? []} vans={(vans.data ?? []).filter((v) => v.status === 'active')} onDone={() => { setAdding(null); shifts.reload(); }} onCancel={() => setAdding(null)} />}
      <div className="cols">
        <section className="main">
          <div className="head">
            <h2>Shifts</h2>
            <label className="row" style={{ fontWeight: 400 }}>Week from <input className="input" type="date" value={weekOf} onChange={(e) => setWeekOf(e.target.value)} style={{ width: 170 }} /></label>
          </div>
          <Loading state={shifts}>
            {() => (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Shifts">
                <table>
                  <thead><tr><th>Who</th><th>Van</th><th>Starts</th><th>Ends</th><th>Clocked</th></tr></thead>
                  <tbody>
                    {shifts.data!.filter((s) => !s.cancelledAt).map((s) => (
                      <tr key={s.id}>
                        <td>{nameOf(s.userId)}</td><td>{vanOf(s.vanId)}</td><td>{fmt(s.start)}</td><td>{fmt(s.end)}</td>
                        <td>{s.clockOutAt ? 'Out' : s.clockInAt ? <span className="badge ok">In</span> : <span className="muted">—</span>}</td>
                      </tr>
                    ))}
                    {shifts.data!.filter((s) => !s.cancelledAt).length === 0 && <tr><td colSpan={5} className="empty">No shifts this week.</td></tr>}
                  </tbody>
                </table>
              </div>
            )}
          </Loading>
        </section>
        <section className="side">
          <h2>Vans</h2>
          <Loading state={vans}>
            {() => (
              <div className="card">
                {vans.data!.length === 0 && <p className="muted small" style={{ margin: 0 }}>No vans yet.</p>}
                {vans.data!.map((v) => (
                  <div key={v.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
                    <span><b>{v.name}</b>{v.capabilities.maxRimIn ? <span className="muted small"> · wheels up to {v.capabilities.maxRimIn}"</span> : null}</span>
                    <span className={`badge ${v.status === 'active' ? 'ok' : v.status === 'maintenance' ? 'warn' : ''}`}>{v.status === 'active' ? 'In service' : v.status === 'maintenance' ? 'Maintenance' : 'Retired'}</span>
                  </div>
                ))}
              </div>
            )}
          </Loading>
        </section>
      </div>
    </div>
  );
}

function NewVan({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [rim, setRim] = useState('22');
  const save = useSave('createVan');
  return (
    <form className="form card" onSubmit={async (e) => {
      e.preventDefault();
      if (await save.run({ body: { name: name.trim(), capabilities: { maxRimIn: Number(rim) } } })) {
        toast('Van added.');
        onDone();
      }
    }}>
      <h3>New van</h3>
      <div className="two">
        <label className="field">Name<input className="input" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Van 5" /></label>
        <label className="field">Largest wheel it can take (inches)<input className="input" type="number" min={13} max={30} value={rim} onChange={(e) => setRim(e.target.value)} /></label>
      </div>
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy}>Add van</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function NewShift({ people, vans, onDone, onCancel }: { people: Array<{ userId: string; name: string }>; vans: Array<{ id: string; name: string }>; onDone: () => void; onCancel: () => void }) {
  const { org } = useConsole();
  const [userId, setUserId] = useState(people[0]?.userId ?? '');
  const [vanId, setVanId] = useState(vans[0]?.id ?? '');
  const [day, setDay] = useState(todayIn(org.timeZone));
  const [start, setStart] = useState('08:00');
  const [end, setEnd] = useState('17:00');
  const save = useSave('createShift');
  return (
    <form className="form card" onSubmit={async (e) => {
      e.preventDefault();
      const body = { userId, start: zonedToUtc(`${day}T${start}`, org.timeZone), end: zonedToUtc(`${day}T${end}`, org.timeZone), ...(vanId ? { vanId } : {}) };
      if (await save.run({ body })) {
        toast('Shift added.');
        onDone();
      }
    }}>
      <h3>New shift</h3>
      {people.length === 0 ? <p className="muted">Nobody on the team does field work yet: invite a technician first.</p> : (
        <div className="two">
          <label className="field">Technician<select className="input" value={userId} onChange={(e) => setUserId(e.target.value)}>{people.map((p) => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select></label>
          <label className="field">Van<select className="input" value={vanId} onChange={(e) => setVanId(e.target.value)}><option value="">No van</option>{vans.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
          <label className="field">Day<input className="input" type="date" required value={day} onChange={(e) => setDay(e.target.value)} /></label>
          <label className="field">From<input className="input" type="time" required value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label className="field">To<input className="input" type="time" required value={end} onChange={(e) => setEnd(e.target.value)} /></label>
        </div>
      )}
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy || !userId}>Add shift</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
