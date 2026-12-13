import { useEffect, useState, type ReactNode } from 'react';
import type { Customer, CustomerDetail, Quote, TireOffer } from '@lugsy/contracts';
import { TIRE_SIZE_PATTERN } from '@lugsy/contracts/light';
import { money, Panel, phoneText, toast, todayIn, useConsole, useLoad, useSave } from '../components/ui';
import { zonedToUtc } from './JobPanel';

/*
 * A phone booking: the office finds or adds the caller, picks their vehicle and tires, the address and a
 * time, prices it with the live price list and books the job. Tires are then ordered automatically, and
 * the customer pays the technician after the fitting (or their card on file is charged).
 */

/** A phone number as people say it, in the API's form (+18135550142); ten digits are read as US. */
export function readPhone(raw: string): string | null {
  const digits = raw.replace(/[^\d+]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(digits)) return digits;
  const d = digits.replace(/\+/g, '');
  if (/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return `+1${d}`;
  if (/^1[2-9]\d{2}[2-9]\d{6}$/.test(d)) return `+${d}`;
  return null;
}

/** A tire size as typed ("225 65 17", "p225/65r17") in the API's form, or null. */
export function readSize(raw: string): string | null {
  const s = raw.toUpperCase().replace(/\s+/g, ' ').trim();
  const m = /^(P|LT)?\s?(\d{3})\s?[/ -]?\s?(\d{2})\s?(Z?R|-|\s)?\s?(\d{2})$/.exec(s);
  const size = m ? `${m[1] === 'LT' ? 'LT' : ''}${m[2]}/${m[3]}R${m[5]}` : s.replace(/^(\d{2})X/, '$1x');
  return TIRE_SIZE_PATTERN.test(size) ? size : null;
}

const WINDOWS = [8, 10, 12, 14, 16].map((h) => ({ start: `${String(h).padStart(2, '0')}:00`, end: `${String(h + 2).padStart(2, '0')}:00`, label: `${h > 12 ? h - 12 : h}${h >= 12 ? ' pm' : ' am'} – ${h + 2 > 12 ? h + 2 - 12 : h + 2}${h + 2 >= 12 ? ' pm' : ' am'}` }));

type Tire = { description: string; unitPriceCents: number; productId?: string };

/*
 * One screen for the whole call (ADR 0034): every step is in view, the price appears as soon as the
 * customer, vehicle and tires are known (no separate "Price it"), and the total with "Book the job"
 * stays in the footer however far the office has scrolled.
 */
export function NewJob({ onClose, onBooked }: { onClose: () => void; onBooked: (jobId: string) => void }) {
  const { client, org } = useConsole();
  const [customer, setCustomer] = useState<Customer | null>(null);
  const detail = useLoad(() => (customer ? client.call('getCustomer', { params: { customerId: customer.id } }) : Promise.resolve(null)), [customer?.id]);
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [count, setCount] = useState(4);
  const [tire, setTire] = useState<Tire | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [day, setDay] = useState(todayIn(org.timeZone));
  const [slot, setSlot] = useState<(typeof WINDOWS)[number] | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const quoteSave = useSave('createQuote');
  const accept = useSave('acceptQuote');
  const book = useSave('createJob');

  const d = detail.data && customer && detail.data.id === customer.id ? detail.data : null;
  const vehicle = d?.vehicles.find((v) => v.id === vehicleId) ?? null;
  const location = d?.locations.find((l) => l.id === locationId) ?? null;
  // A customer with one vehicle or one address has it picked for them.
  useEffect(() => {
    if (!d) return;
    if (d.vehicles.length === 1 && !vehicleId) setVehicleId(d.vehicles[0]!.id);
    if (d.locations.length === 1 && !locationId) setLocationId(d.locations[0]!.id);
  }, [d, vehicleId, locationId]);

  // The price follows what was picked: anything that changes it prices again, a moment later.
  const priceKey = customer && vehicleId && tire ? JSON.stringify([customer.id, vehicleId, count, tire]) : null;
  useEffect(() => {
    setQuote(null);
    if (!priceKey || !customer || !tire) return;
    let live = true;
    const t = setTimeout(async () => {
      const q = await quoteSave.run({ body: { customerId: customer.id, ...(vehicleId ? { vehicleId } : {}), tire, tireCount: count } });
      if (live && q) setQuote(q);
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [priceKey]);

  const windowFor = (w: (typeof WINDOWS)[number]) => ({ start: zonedToUtc(`${day}T${w.start}`, org.timeZone), end: zonedToUtc(`${day}T${w.end}`, org.timeZone) });
  const passed = (w: (typeof WINDOWS)[number]) => Date.parse(windowFor(w).end) <= Date.now();
  useEffect(() => {
    if (slot && passed(slot)) setSlot(null);
  }, [day]);
  const ready = Boolean(quote && locationId && slot && !passed(slot));

  const confirm = async () => {
    if (!quote || !locationId || !slot) return;
    const accepted = quote.status === 'accepted' ? quote : await accept.run({ params: { quoteId: quote.id }, body: { version: quote.version } });
    if (!accepted) return;
    setQuote(accepted);
    const job = await book.run({ body: { quoteId: accepted.id, locationId, window: windowFor(slot) } });
    if (job) {
      toast('Job booked. Its tires are being ordered.');
      onBooked(job.id);
    }
  };

  const reset = () => { setCustomer(null); setVehicleId(null); setLocationId(null); setTire(null); };
  const stepOf = !customer ? 1 : !vehicleId ? 2 : !tire ? 3 : !locationId ? 4 : !slot ? 5 : 6;
  const vehicleName = vehicle ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') : null;
  const problem = quoteSave.error ? (quoteSave.code === 'pricing.no_published_price_list' ? 'Publish a price list on the Prices screen first.' : quoteSave.error) : (accept.error || book.error) ? (book.code === 'job.window_in_past' ? 'That window has already passed. Pick another.' : (accept.error ?? book.error)) : null;

  return (
    <Panel
      title="New job"
      wide
      onClose={onClose}
      footer={
        <>
          <div className="foot-total">
            <span className="muted small">{quote ? `${count} tire${count === 1 ? '' : 's'}, fitted` : priceKey ? 'Pricing…' : 'Total'}</span>
            <span className="num">{quote ? money(quote.totalCents, quote.currency) : '—'}</span>
          </div>
          {problem && <p className="error small foot-problem">{problem}</p>}
          <button className="btn primary big" disabled={!ready || accept.busy || book.busy} onClick={() => void confirm()}>{book.busy || accept.busy ? 'Booking…' : 'Book the job'}</button>
        </>
      }
    >
      <div className="book">
        <div className="book-steps">
          <Step n={1} title="Customer" state={customer ? 'done' : 'now'}>
            {customer ? (
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span><b>{customer.name}</b>{customer.phone ? <span className="muted"> {phoneText(customer.phone)}</span> : null}</span>
                <button className="btn link small" onClick={reset}>Change</button>
              </div>
            ) : <FindCustomer onPick={setCustomer} />}
          </Step>
          <Step n={2} title="Vehicle" state={vehicleId ? 'done' : stepOf === 2 ? 'now' : 'later'}>
            {customer && (d ? <PickVehicle key={d.id} detail={d} vehicleId={vehicleId} onPick={setVehicleId} onAdded={(id) => { detail.reload(); setVehicleId(id); }} /> : <span className="skel" style={{ height: 44 }} />)}
          </Step>
          <Step n={3} title="Tires" state={tire ? 'done' : stepOf === 3 ? 'now' : 'later'}>
            {customer && vehicleId && <PickTires size={vehicle?.frontTireSize ?? null} count={count} onCount={setCount} tire={tire} onPick={setTire} />}
          </Step>
          <Step n={4} title="Address" state={locationId ? 'done' : stepOf === 4 ? 'now' : 'later'}>
            {d && tire && <PickLocation key={d.id} detail={d} locationId={locationId} onPick={setLocationId} onAdded={(id) => { detail.reload(); setLocationId(id); }} />}
          </Step>
          <Step n={5} title="When" state={slot ? 'done' : stepOf === 5 ? 'now' : 'later'}>
            {tire && locationId && (
              <div className="form">
                <label className="field" style={{ maxWidth: 220 }}>Day<input className="input" type="date" min={todayIn(org.timeZone)} value={day} onChange={(e) => setDay(e.target.value)} /></label>
                <div className="slots" role="radiogroup" aria-label="Arrival window">
                  {WINDOWS.map((w) => (
                    <button key={w.start} role="radio" aria-checked={slot?.start === w.start} className={slot?.start === w.start ? 'on' : ''} disabled={passed(w)} onClick={() => setSlot(w)}>{w.label}</button>
                  ))}
                </div>
                {WINDOWS.every(passed) && <p className="muted small">Every window today has passed: pick another day.</p>}
              </div>
            )}
          </Step>
        </div>

        <aside className="book-summary card" aria-label="Booking summary">
          <h3>Summary</h3>
          <dl className="sum-list">
            <div><dt>Customer</dt><dd className={customer ? '' : 'none'}>{customer?.name ?? 'Not chosen'}</dd></div>
            <div><dt>Vehicle</dt><dd className={vehicle ? '' : 'none'}>{vehicleName || (vehicle ? 'Vehicle' : 'Not chosen')}{vehicle?.frontTireSize ? <span className="muted"> {vehicle.frontTireSize}</span> : null}</dd></div>
            <div><dt>Tires</dt><dd className={tire ? '' : 'none'}>{tire ? `${count} × ${tire.description}` : 'Not chosen'}</dd></div>
            <div><dt>Address</dt><dd className={location ? '' : 'none'}>{location ? `${location.address.line1}, ${location.address.city}` : 'Not chosen'}</dd></div>
            <div><dt>When</dt><dd className={slot ? '' : 'none'}>{slot ? `${new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`))}, ${slot.label}` : 'Not chosen'}</dd></div>
          </dl>
          {quote && (
            <table className="sum-lines">
              <tbody>
                {quote.lines.map((l, i) => <tr key={i}><td>{l.quantity > 1 ? `${l.quantity} × ` : ''}{l.description}</td><td className="tnum" style={{ textAlign: 'right' }}>{money(l.totalCents, quote.currency)}</td></tr>)}
              </tbody>
            </table>
          )}
          <p className="muted small">The customer pays after the fitting. A card they saved when booking online is charged automatically.</p>
        </aside>
      </div>
    </Panel>
  );
}

function Step({ n, title, state, children }: { n: number; title: string; state: 'done' | 'now' | 'later'; children: ReactNode }) {
  return (
    <section className={`step ${state}`} aria-label={title}>
      <span className={`step-n ${state === 'later' ? '' : state}`} aria-hidden="true">{state === 'done' ? '✓' : n}</span>
      <h3>{title}</h3>
      {state !== 'later' && children && <div className="step-body">{children}</div>}
    </section>
  );
}

function FindCustomer({ onPick }: { onPick: (c: Customer) => void }) {
  const { client } = useConsole();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const found = useLoad(() => (search.length >= 3 ? client.call('listCustomers', { query: { search, limit: 8 } }).then((r) => r.items) : Promise.resolve([])), [search]);
  if (adding) return <AddCustomer initial={q} onAdded={onPick} onCancel={() => setAdding(false)} />;
  return (
    <>
      <input className="input" autoFocus placeholder="Name, phone or email" value={q} onChange={(e) => setQ(e.target.value)} />
      {search.length >= 3 && (
        <div className="picks">
          {(found.data ?? []).map((c) => (
            <button key={c.id} className="pick" onClick={() => onPick(c)}><b>{c.name}</b><span className="muted small">{[c.phone ? phoneText(c.phone) : null, c.email].filter(Boolean).join(' · ')}</span></button>
          ))}
          {found.data && found.data.length === 0 && <p className="muted small">Nobody on file matches.</p>}
        </div>
      )}
      <button className="btn link small" style={{ marginTop: 8 }} onClick={() => setAdding(true)}>New customer</button>
    </>
  );
}

function AddCustomer({ initial, onAdded, onCancel }: { initial: string; onAdded: (c: Customer) => void; onCancel: () => void }) {
  const looksLikePhone = /\d{4}/.test(initial);
  const [f, setF] = useState({ name: looksLikePhone ? '' : initial, phone: looksLikePhone ? initial : '', email: '', textsOk: false });
  const [anyway, setAnyway] = useState(false);
  const save = useSave('createCustomer');
  const phone = f.phone.trim() ? readPhone(f.phone) : null;
  const badPhone = f.phone.trim() !== '' && !phone;
  return (
    <form className="form" onSubmit={async (e) => {
      e.preventDefault();
      if (badPhone) return;
      const c = await save.run({ body: { name: f.name.trim(), phone, email: f.email.trim() || null, textsOk: f.textsOk && Boolean(phone), marketingOk: false, allowDuplicate: anyway } });
      if (c) onAdded(c);
    }}>
      <label className="field">Name<input className="input" required maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus /></label>
      <div className="two">
        <label className="field">Mobile<input className="input" type="tel" value={f.phone} aria-invalid={badPhone} onChange={(e) => setF({ ...f, phone: e.target.value })} placeholder="(813) 555-0142" /></label>
        <label className="field">Email <span className="muted small">(optional)</span><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
      </div>
      {badPhone && <p className="error">That phone number does not look right.</p>}
      <label className="check"><input type="checkbox" checked={f.textsOk} disabled={!phone} onChange={(e) => setF({ ...f, textsOk: e.target.checked })} /><span>They agreed to texts about this booking<br /><small className="muted">Only tick this when they said yes.</small></span></label>
      {save.code === 'customer.possible_duplicate' ? (
        <div className="banner">
          Someone with this phone or email is already on file: search for them instead.
          <label className="check" style={{ marginTop: 8 }}><input type="checkbox" checked={anyway} onChange={(e) => setAnyway(e.target.checked)} />This is a different person</label>
        </div>
      ) : save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy}>Add customer</button><button type="button" className="btn" onClick={onCancel}>Back to search</button></div>
    </form>
  );
}

function PickVehicle({ detail, vehicleId, onPick, onAdded }: { detail: CustomerDetail; vehicleId: string | null; onPick: (id: string) => void; onAdded: (id: string) => void }) {
  const [adding, setAdding] = useState(detail.vehicles.length === 0);
  const [f, setF] = useState({ year: '', make: '', model: '', size: '' });
  const save = useSave('addVehicle');
  const size = readSize(f.size);
  return (
    <>
      {detail.vehicles.length > 0 && (
        <div className="picks">
          {detail.vehicles.map((v) => (
            <button key={v.id} className={`pick${vehicleId === v.id ? ' on' : ''}`} onClick={() => onPick(v.id)}>
              <b>{[v.year, v.make, v.model].filter(Boolean).join(' ') || 'Vehicle'}</b>
              <span className="muted small">{v.frontTireSize ?? 'Tire size not on file'}</span>
            </button>
          ))}
        </div>
      )}
      {adding ? (
        <form className="form" style={{ marginTop: 10 }} onSubmit={async (e) => {
          e.preventDefault();
          const v = await save.run({ params: { customerId: detail.id }, body: { ...(f.year ? { year: Number(f.year) } : {}), make: f.make.trim(), model: f.model.trim(), ...(size ? { frontTireSize: size } : {}) } });
          if (v) {
            setAdding(false);
            onAdded(v.id);
          }
        }}>
          <div className="two">
            <label className="field">Year<input className="input" inputMode="numeric" maxLength={4} value={f.year} onChange={(e) => setF({ ...f, year: e.target.value.replace(/\D/g, '') })} /></label>
            <label className="field">Make<input className="input" required maxLength={60} value={f.make} onChange={(e) => setF({ ...f, make: e.target.value })} placeholder="Toyota" /></label>
            <label className="field">Model<input className="input" required maxLength={60} value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} placeholder="RAV4" /></label>
            <label className="field">Tire size<input className="input" value={f.size} aria-invalid={f.size !== '' && !size} onChange={(e) => setF({ ...f, size: e.target.value })} placeholder="225/65R17" /></label>
          </div>
          {f.size && !size && <p className="error">That is not a tire size (it’s on the tire’s sidewall, like 225/65R17).</p>}
          {save.error && <p className="error">{save.error}</p>}
          <div className="row"><button className="btn primary" disabled={save.busy || (f.size !== '' && !size)}>Add vehicle</button>{detail.vehicles.length > 0 && <button type="button" className="btn" onClick={() => setAdding(false)}>Cancel</button>}</div>
        </form>
      ) : (
        <button className="btn link small" style={{ marginTop: 8 }} onClick={() => setAdding(true)}>Another vehicle</button>
      )}
    </>
  );
}

function PickTires({ size, count, onCount, tire, onPick }: { size: string | null; count: number; onCount: (n: number) => void; tire: { description: string; unitPriceCents: number; productId?: string } | null; onPick: (t: { description: string; unitPriceCents: number; productId?: string } | null) => void }) {
  const { client } = useConsole();
  const offers = useLoad(() => (size ? client.call('listTireOffers', { query: { size, active: 'true' } }).then((r) => r.items) : Promise.resolve([] as TireOffer[])), [size]);
  const [other, setOther] = useState(false);
  const [f, setF] = useState({ description: '', price: '' });
  const label = (o: TireOffer) => `${o.brand} ${o.model} ${o.size}`;
  return (
    <>
      <div className="row" style={{ gap: 10, marginBottom: 10 }}>
        <span className="muted small">How many</span>
        <div className="slots" role="radiogroup" aria-label="How many tires">
          {[1, 2, 3, 4, 5, 6].map((n) => <button key={n} role="radio" aria-checked={count === n} className={count === n ? 'on' : ''} onClick={() => onCount(n)}>{n}</button>)}
        </div>
      </div>
      {!size && <p className="muted small">No tire size on file for this vehicle: enter the tire below.</p>}
      {size && offers.data && offers.data.length === 0 && <p className="muted small">You don’t sell a tire in {size} yet (Prices screen). Enter it below.</p>}
      <div className="picks">
        {(offers.data ?? []).map((o) => (
          <button key={o.id} className={`pick${tire?.description === label(o) ? ' on' : ''}`} onClick={() => { setOther(false); onPick({ description: label(o), unitPriceCents: o.unitPriceCents, ...(o.productId ? { productId: o.productId } : {}) }); }}>
            <b>{o.brand} {o.model}</b><span className="muted small">{o.size}, {money(o.unitPriceCents, o.currency)} each</span>
          </button>
        ))}
      </div>
      {other || !size || (offers.data && offers.data.length === 0) ? (
        <div className="two" style={{ marginTop: 10 }}>
          <label className="field">Tire<input className="input" maxLength={120} value={f.description} onChange={(e) => { setF({ ...f, description: e.target.value }); onPick(null); }} placeholder={`Brand model ${size ?? '225/65R17'}`} /></label>
          <label className="field">Price each<input className="input" inputMode="decimal" value={f.price} onChange={(e) => { setF({ ...f, price: e.target.value }); onPick(null); }} placeholder="0.00" /></label>
          <button className="btn small" disabled={f.description.trim().length < 3 || !/^\d+(\.\d{1,2})?$/.test(f.price)} onClick={() => onPick({ description: f.description.trim(), unitPriceCents: Math.round(Number(f.price) * 100) })}>Use this tire</button>
        </div>
      ) : (
        <button className="btn link small" style={{ marginTop: 8 }} onClick={() => { setOther(true); onPick(null); }}>Another tire</button>
      )}
    </>
  );
}

function PickLocation({ detail, locationId, onPick, onAdded }: { detail: CustomerDetail; locationId: string | null; onPick: (id: string) => void; onAdded: (id: string) => void }) {
  const [adding, setAdding] = useState(detail.locations.length === 0);
  const [f, setF] = useState({ line1: '', line2: '', city: '', region: '', postalCode: '', siteNotes: '' });
  const save = useSave('addLocation');
  return (
    <>
      {detail.locations.length > 0 && (
        <div className="picks">
          {detail.locations.map((l) => (
            <button key={l.id} className={`pick${locationId === l.id ? ' on' : ''}`} onClick={() => onPick(l.id)}>
              <b>{l.label ?? l.address.line1}</b><span className="muted small">{l.label ? `${l.address.line1}, ` : ''}{l.address.city}</span>
            </button>
          ))}
        </div>
      )}
      {adding ? (
        <form className="form" style={{ marginTop: 10 }} onSubmit={async (e) => {
          e.preventDefault();
          const address = { line1: f.line1.trim(), ...(f.line2.trim() ? { line2: f.line2.trim() } : {}), city: f.city.trim(), region: f.region.trim(), postalCode: f.postalCode.trim(), country: 'US' };
          // No map point: the API looks the address up.
          const l = await save.run({ params: { customerId: detail.id }, body: { address, ...(f.siteNotes.trim() ? { siteNotes: f.siteNotes.trim() } : {}) } });
          if (l) {
            setAdding(false);
            onAdded(l.id);
          }
        }}>
          <label className="field">Street address<input className="input" required maxLength={120} value={f.line1} onChange={(e) => setF({ ...f, line1: e.target.value })} /></label>
          <div className="two">
            <label className="field">City<input className="input" required maxLength={80} value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} /></label>
            <label className="field">State<input className="input" required maxLength={40} value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} placeholder="FL" /></label>
            <label className="field">ZIP<input className="input" required maxLength={12} value={f.postalCode} onChange={(e) => setF({ ...f, postalCode: e.target.value })} /></label>
            <label className="field">Apt, suite <span className="muted small">(optional)</span><input className="input" maxLength={120} value={f.line2} onChange={(e) => setF({ ...f, line2: e.target.value })} /></label>
          </div>
          <label className="field">Notes for the technician <span className="muted small">(optional)</span><input className="input" maxLength={500} value={f.siteNotes} onChange={(e) => setF({ ...f, siteNotes: e.target.value })} placeholder="Gate code, parking spot" /></label>
          {save.error && <p className="error">{save.code === 'address.not_found' ? 'We could not find that address. Check the street, city and ZIP.' : save.error}</p>}
          <div className="row"><button className="btn primary" disabled={save.busy}>{save.busy ? 'Finding it…' : 'Add address'}</button>{detail.locations.length > 0 && <button type="button" className="btn" onClick={() => setAdding(false)}>Cancel</button>}</div>
        </form>
      ) : (
        <button className="btn link small" style={{ marginTop: 8 }} onClick={() => setAdding(true)}>Another address</button>
      )}
    </>
  );
}
