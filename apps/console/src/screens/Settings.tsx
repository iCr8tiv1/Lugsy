import { useEffect, useState, type ChangeEvent } from 'react';
import { LugsyApiError } from '@lugsy/sdk';
import { Loading, toast, useConsole, useLoad, useSave } from '../components/ui';

/*
 * The company's settings: its name and time zone, its booking site, how routes are planned, and the
 * payment account it charges customers on. Owners and admins (org.manage) see this screen; each part
 * is shown to whoever holds its permission.
 */

const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'];
const bookingBase = (import.meta.env.VITE_LUGSY_BOOKING_URL as string | undefined)?.replace(/\/$/, '') || null;

/** A missing resource (no booking page yet, no payment account yet) is an answer, not a failure. */
const orNull = <T,>(p: Promise<T>): Promise<T | null> => p.catch((e) => (e instanceof LugsyApiError && e.status === 404 ? null : Promise.reject(e)));

export function Settings() {
  const { can } = useConsole();
  return (
    <div className="page">
      <div className="head"><h1>Settings</h1></div>
      <div className="cols">
        <section className="main">
          <Company />
          <BookingPage />
          {can('dispatch.view') && <Planning />}
        </section>
        <section className="side">
          <Payments />
        </section>
      </div>
    </div>
  );
}

function Company() {
  const { client } = useConsole();
  const org = useLoad(() => client.call('getOrganization', {}), []);
  const [name, setName] = useState('');
  const [zone, setZone] = useState('');
  const save = useSave('updateOrganization');
  useEffect(() => {
    if (org.data) {
      setName(org.data.name);
      setZone(org.data.timeZone);
    }
  }, [org.data]);
  return (
    <div className="card">
      <h2 className="h3">Company</h2>
      <Loading state={org}>
        {() => (
          <form className="form" onSubmit={async (e) => {
            e.preventDefault();
            const o = org.data!;
            const body = { version: o.version, ...(name.trim() !== o.name ? { name: name.trim() } : {}), ...(zone !== o.timeZone ? { timeZone: zone } : {}) };
            if (Object.keys(body).length === 1) return toast('Nothing changed.');
            if (await save.run({ body })) {
              // Times on every screen follow the company's zone: start again with the new one.
              if (zone !== o.timeZone) location.reload();
              else {
                toast('Saved.');
                org.reload();
              }
            }
          }}>
            <div className="two">
              <label className="field">Name<input className="input" required minLength={2} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label className="field">Time zone
                <select className="input" value={zone} onChange={(e) => setZone(e.target.value)}>
                  {[...new Set([zone, ...ZONES])].filter(Boolean).map((z) => <option key={z} value={z}>{z.replace('America/', '').replace('Pacific/', '').replace(/_/g, ' ')}</option>)}
                </select>
              </label>
            </div>
            <p className="muted small" style={{ margin: 0 }}>Plan: {org.data!.planKey} · prices in {org.data!.currency}. Windows, routes and messages use the time zone.</p>
            {save.error && <p className="error">{save.error}</p>}
            <div className="row"><button className="btn primary" disabled={save.busy}>Save</button></div>
          </form>
        )}
      </Loading>
    </div>
  );
}

function BookingPage() {
  const { client, org } = useConsole();
  const page = useLoad(() => orNull(client.call('getBookingPage', {})), []);
  const [f, setF] = useState({ slug: '', enabled: false, windowMinutes: 120, leadMinutes: 240, horizonDays: 14, jobsPerWindow: 1, holdMinutes: 15 });
  const save = useSave('setBookingPage');
  const flagOn = org.flags.includes('booking_site');
  useEffect(() => {
    if (page.data) {
      const { slug, enabled, windowMinutes, leadMinutes, horizonDays, jobsPerWindow, holdMinutes } = page.data;
      setF({ slug, enabled, windowMinutes, leadMinutes, horizonDays, jobsPerWindow, holdMinutes });
    } else if (page.data === null) {
      setF((cur) => ({ ...cur, slug: cur.slug || org.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) }));
    }
  }, [page.data, org.name]);
  const num = (k: keyof typeof f) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: Number(e.target.value) });
  const url = bookingBase && f.slug ? `${bookingBase}/${f.slug}` : null;
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 className="h3">Booking site</h2>
        {page.data && <span className={`badge ${page.data.enabled ? 'ok' : ''}`}>{page.data.enabled ? 'Taking bookings' : 'Off'}</span>}
      </div>
      <Loading state={page}>
        {() => (
          <form className="form" onSubmit={async (e) => {
            e.preventDefault();
            const body = { ...f, ...(page.data ? { version: page.data.version } : {}) };
            if (await save.run({ body })) {
              toast(page.data ? 'Booking site saved.' : 'Booking site created.');
              page.reload();
            }
          }}>
            {!page.data && <p className="muted small" style={{ margin: 0 }}>Customers book a time and tires, and save a card. Choose its address and how bookings work.</p>}
            <label className="field">Address
              <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                {bookingBase && <span className="muted small" style={{ whiteSpace: 'nowrap' }}>{bookingBase.replace(/^https?:\/\//, '')}/</span>}
                <input className="input" required pattern="[a-z0-9]([a-z0-9]|-){1,38}[a-z0-9]" title="3 to 40 lowercase letters, digits or dashes" value={f.slug} onChange={(e) => setF({ ...f, slug: e.target.value.toLowerCase() })} />
              </div>
            </label>
            {save.code === 'booking.page_slug_taken' && <p className="error">Another company uses that address. Try another.</p>}
            <div className="two">
              <label className="field">Arrival windows
                <select className="input" value={f.windowMinutes} onChange={num('windowMinutes')}>{[60, 90, 120, 180, 240].map((m) => <option key={m} value={m}>{m >= 120 ? `${m / 60} hours` : `${m} minutes`}</option>)}</select>
              </label>
              <label className="field">Earliest booking
                <select className="input" value={f.leadMinutes} onChange={num('leadMinutes')}>{[[60, '1 hour ahead'], [120, '2 hours ahead'], [240, '4 hours ahead'], [720, '12 hours ahead'], [1440, 'The next day']].map(([m, l]) => <option key={m} value={m}>{l}</option>)}</select>
              </label>
              <label className="field">Book up to (days ahead)<input className="input" type="number" min={1} max={60} value={f.horizonDays} onChange={num('horizonDays')} /></label>
              <label className="field">Jobs per technician per window<input className="input" type="number" min={1} max={8} value={f.jobsPerWindow} onChange={num('jobsPerWindow')} /></label>
              <label className="field">Hold a time while the card is saved (minutes)<input className="input" type="number" min={5} max={60} value={f.holdMinutes} onChange={num('holdMinutes')} /></label>
            </div>
            <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Take bookings</label>
            {f.enabled && !flagOn && <p className="muted small">The booking site is not switched on for your company yet; LUGSY turns it on.</p>}
            <p className="muted small" style={{ margin: 0 }}>The tires customers can choose are set on the Prices screen.</p>
            {save.error && save.code !== 'booking.page_slug_taken' && <p className="error">{save.error}</p>}
            <div className="row">
              <button className="btn primary" disabled={save.busy}>{page.data ? 'Save' : 'Create booking site'}</button>
              {url && page.data?.enabled && <a className="btn link" href={url} target="_blank" rel="noreferrer">Open the site</a>}
            </div>
          </form>
        )}
      </Loading>
    </div>
  );
}

function Planning() {
  const { client, can } = useConsole();
  const settings = useLoad(() => client.call('getDispatchSettings', {}), []);
  const [f, setF] = useState<null | { averageSpeedKmh: number; roadFactor: number; serviceMinutesBase: number; serviceMinutesPerTire: number; bufferMinutes: number; autoPlan: boolean; planAt: string; autoAssign: boolean }>(null);
  const save = useSave('setDispatchSettings');
  useEffect(() => {
    if (settings.data) {
      const d = settings.data;
      setF({ averageSpeedKmh: d.averageSpeedKmh, roadFactor: d.roadFactor, serviceMinutesBase: d.serviceMinutesBase, serviceMinutesPerTire: d.serviceMinutesPerTire, bufferMinutes: d.bufferMinutes, autoPlan: d.autoPlan, planAt: d.planAt, autoAssign: d.autoAssign });
    }
  }, [settings.data]);
  const edit = can('dispatch.manage');
  const mph = f ? Math.round(f.averageSpeedKmh / 1.609) : 0;
  return (
    <div className="card">
      <h2 className="h3">Route planning</h2>
      <Loading state={settings}>
        {() =>
          f && (
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              if (await save.run({ body: { ...f, ...(settings.data!.version > 0 ? { version: settings.data!.version } : {}) } })) {
                toast('Planning settings saved.');
                settings.reload();
              }
            }}>
              <fieldset disabled={!edit} style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 12 }}>
                <div className="two">
                  <label className="field">Average driving speed (mph)<input className="input" type="number" min={7} max={74} value={mph} onChange={(e) => setF({ ...f, averageSpeedKmh: Math.round(Number(e.target.value) * 1.609) })} /></label>
                  <label className="field">Extra time per drive (minutes)<input className="input" type="number" min={0} max={60} value={f.bufferMinutes} onChange={(e) => setF({ ...f, bufferMinutes: Number(e.target.value) })} /></label>
                  <label className="field">Time on site per job (minutes)<input className="input" type="number" min={5} max={180} value={f.serviceMinutesBase} onChange={(e) => setF({ ...f, serviceMinutesBase: Number(e.target.value) })} /></label>
                  <label className="field">Plus per tire (minutes)<input className="input" type="number" min={0} max={60} value={f.serviceMinutesPerTire} onChange={(e) => setF({ ...f, serviceMinutesPerTire: Number(e.target.value) })} /></label>
                </div>
                <label className="check"><input type="checkbox" checked={f.autoPlan} onChange={(e) => setF({ ...f, autoPlan: e.target.checked })} /> Build tomorrow’s routes every day at <input className="input" type="time" value={f.planAt} onChange={(e) => setF({ ...f, planAt: e.target.value })} style={{ width: 120, marginLeft: 6 }} /></label>
                <label className="check"><input type="checkbox" checked={f.autoAssign} onChange={(e) => setF({ ...f, autoAssign: e.target.checked })} /> Give each planned job to its route’s technician</label>
                <p className="muted small" style={{ margin: 0 }}>Four tires take about {f.serviceMinutesBase + 4 * f.serviceMinutesPerTire} minutes on site.</p>
              </fieldset>
              {save.error && <p className="error">{save.error}</p>}
              {edit && <div className="row"><button className="btn primary" disabled={save.busy}>Save</button></div>}
            </form>
          )
        }
      </Loading>
    </div>
  );
}

function Payments() {
  const { client } = useConsole();
  const account = useLoad(() => orNull(client.call('getPaymentAccount', {})), []);
  const [ref, setRef] = useState('');
  const save = useSave('setPaymentAccount');
  return (
    <div className="card">
      <h2 className="h3">Payments</h2>
      <Loading state={account}>
        {() => (
          <>
            {account.data ? (
              <dl className="facts" style={{ marginTop: 8 }}>
                <dt>Account</dt><dd>{account.data.accountRef}</dd>
                <dt>Status</dt><dd>{account.data.chargesEnabled ? <span className="badge ok">Can take payments</span> : <span className="badge warn">Not ready to charge yet</span>}</dd>
              </dl>
            ) : (
              <p className="muted small">No payment account yet. Customers’ cards are charged on your company’s own account with the payment provider, and the money goes straight to you.</p>
            )}
            <form className="form" style={{ marginTop: 12 }} onSubmit={async (e) => {
              e.preventDefault();
              if (await save.run({ body: { accountRef: ref.trim() } })) {
                toast('Payment account connected.');
                setRef('');
                account.reload();
              }
            }}>
              <label className="field">{account.data ? 'Use another account' : 'Your account ID with the payment provider'}
                <input className="input" required pattern="[A-Za-z0-9_]{3,64}" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="acct_…" />
              </label>
              {save.error && <p className="error">{save.error}</p>}
              <div className="row"><button className="btn" disabled={save.busy || !ref.trim()}>Connect</button></div>
            </form>
          </>
        )}
      </Loading>
    </div>
  );
}
