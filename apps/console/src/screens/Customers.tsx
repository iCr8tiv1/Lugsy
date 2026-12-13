import { useEffect, useState } from 'react';
import type { Customer } from '@lugsy/contracts';
import { IconPlus } from '../components/icons';
import { Loading, Panel, phoneText, toast, useConsole, useItem, useLoad, useSave } from '../components/ui';

/** Customers: type-ahead search, details with vehicles and places, and adding one. */
export function Customers() {
  const { client, can } = useConsole();
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  // #customers/<id> opens a customer (the command bar's search lands here); #customers/new adds one.
  const [item, setItem] = useItem('customers');
  const open = item && item !== 'new' ? item : null;
  const adding = item === 'new' && can('customers.manage');
  const setOpen = (id: string | null) => setItem(id);
  useEffect(() => {
    const t = setTimeout(() => setSearch(typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed]);
  const list = useLoad(() => client.call('listCustomers', { query: { limit: 50, ...(search ? { search } : {}) } }), [search]);

  return (
    <div className="page">
      <div className="head">
        <h1>Customers</h1>
        <div className="row">
          <input className="input search" type="search" placeholder="Search name, email or phone" aria-label="Search customers" value={typed} onChange={(e) => setTyped(e.target.value)} />
          {can('customers.manage') && <button className="btn primary" onClick={() => setItem('new')}><IconPlus />Add customer</button>}
        </div>
      </div>
      <Loading state={list}>
        {() => (
          <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Customers">
            <table className="people-table">
              <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Texts</th></tr></thead>
              <tbody>
                {list.data!.items.map((c) => (
                  <tr key={c.id} className="click" onClick={() => setOpen(c.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setOpen(c.id)}>
                    <td className="c-name">{c.erasedAt ? <span className="muted">Erased customer</span> : <b>{c.name}</b>}</td>
                    <td className="c-email">{c.email ?? <span className="muted">—</span>}</td>
                    <td className="c-phone tnum">{c.phone ? <a href={`tel:${c.phone}`} onClick={(e) => e.stopPropagation()}>{phoneText(c.phone)}</a> : <span className="muted">—</span>}</td>
                    <td className="c-texts">{c.textsOk ? <span className="badge ok">Texts OK</span> : <span className="muted small">No texts</span>}</td>
                  </tr>
                ))}
                {list.data!.items.length === 0 && <tr><td colSpan={4} className="empty">{search ? 'Nobody matches.' : 'No customers yet.'}</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </Loading>
      {open && <CustomerPanel customerId={open} onClose={() => setOpen(null)} onChanged={list.reload} />}
      {adding && <NewCustomer onClose={() => setItem(null)} onCreated={(c) => { list.reload(); setOpen(c.id); }} />}
    </div>
  );
}

function CustomerPanel({ customerId, onClose, onChanged }: { customerId: string; onClose: () => void; onChanged: () => void }) {
  const { client, can } = useConsole();
  const detail = useLoad(() => client.call('getCustomer', { params: { customerId } }), [customerId]);
  const save = useSave('updateCustomer');
  return (
    <Panel title="Customer" onClose={onClose}>
      <Loading state={detail}>
        {() => {
          const c = detail.data!;
          if (c.erasedAt) return <div className="card muted">This customer's details were erased on request.</div>;
          return (
            <>
              <div className="card">
                <h3>{c.name}</h3>
                <dl className="facts" style={{ marginTop: 8 }}>
                  <dt>Email</dt><dd>{c.email ?? '—'}</dd>
                  <dt>Phone</dt><dd>{c.phone ? <a href={`tel:${c.phone}`}>{phoneText(c.phone)}</a> : '—'}</dd>
                  <dt>Texts</dt>
                  <dd>
                    {c.textsOk ? 'Agreed to texts about bookings' : 'No texts'}
                    {can('customers.manage') && c.phone && (
                      <button className="btn link" disabled={save.busy} onClick={async () => {
                        // Only record consent the customer gave: the office says so when it ticks this.
                        if (await save.run({ params: { customerId }, body: { version: c.version, textsOk: !c.textsOk } })) {
                          toast(c.textsOk ? 'Texts turned off.' : 'Consent to texts recorded.');
                          detail.reload();
                          onChanged();
                        }
                      }}>{c.textsOk ? 'Turn off' : 'Customer agreed to texts'}</button>
                    )}
                  </dd>
                  <dt>Marketing</dt><dd>{c.marketingOk ? 'Agreed' : 'No'}</dd>
                </dl>
                {save.error && <p className="error">{save.error}</p>}
              </div>
              <div className="card">
                <h3>Vehicles</h3>
                {c.vehicles.length === 0 ? <p className="muted small">None yet.</p> : (
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                    {c.vehicles.map((v) => <li key={v.id}>{[v.year, v.make, v.model, v.trim].filter(Boolean).join(' ')}{v.frontTireSize ? <span className="muted"> · {v.frontTireSize}</span> : null}{v.plate ? <span className="muted"> · {v.plate}</span> : null}</li>)}
                  </ul>
                )}
              </div>
              <div className="card">
                <h3>Places</h3>
                {c.locations.length === 0 ? <p className="muted small">None yet.</p> : (
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                    {c.locations.map((l) => <li key={l.id}>{l.label ? <b>{l.label}: </b> : null}{l.address.line1}, {l.address.city} {l.address.postalCode}</li>)}
                  </ul>
                )}
              </div>
            </>
          );
        }}
      </Loading>
    </Panel>
  );
}

function NewCustomer({ onClose, onCreated }: { onClose: () => void; onCreated: (c: Customer) => void }) {
  const [form, setForm] = useState({ name: '', email: '', phone: '', textsOk: false, marketingOk: false });
  const [duplicate, setDuplicate] = useState(false);
  const save = useSave('createCustomer');
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  return (
    <Panel title="Add customer" onClose={onClose}>
      <form className="form card" onSubmit={async (e) => {
        e.preventDefault();
        const c = await save.run({ body: { name: form.name.trim(), email: form.email.trim() || null, phone: form.phone.trim() || null, textsOk: form.textsOk && !!form.phone.trim(), marketingOk: form.marketingOk, allowDuplicate: duplicate } });
        if (c) {
          toast('Customer added.');
          onCreated(c);
        }
      }}>
        <label className="field">Name<input className="input" required maxLength={120} value={form.name} onChange={set('name')} /></label>
        <div className="two">
          <label className="field">Email<input className="input" type="email" value={form.email} onChange={set('email')} /></label>
          <label className="field">Phone <small>with country code, e.g. +18135550142</small><input className="input" type="tel" pattern="\+[1-9][0-9]{7,14}" value={form.phone} onChange={set('phone')} /></label>
        </div>
        <label className="check"><input type="checkbox" checked={form.textsOk} disabled={!form.phone.trim()} onChange={set('textsOk')} /><span>The customer agreed to texts about their bookings<br /><small className="muted">Only tick this when they said yes. Email about bookings needs no separate agreement.</small></span></label>
        <label className="check"><input type="checkbox" checked={form.marketingOk} onChange={set('marketingOk')} />The customer agreed to marketing</label>
        {save.code === 'customer.possible_duplicate' ? (
          <div className="banner">
            A customer with this phone or email is already on file. Search for them instead, or add this one anyway if it is a different person.
            <label className="check" style={{ marginTop: 8 }}><input type="checkbox" checked={duplicate} onChange={(e) => setDuplicate(e.target.checked)} />Add anyway: this is a different person</label>
          </div>
        ) : save.error && <p className="error">{save.error}</p>}
        <div className="row"><button className="btn primary" disabled={save.busy}>Add customer</button></div>
      </form>
    </Panel>
  );
}
