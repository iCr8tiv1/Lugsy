import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { BookingOffers, BookingSite, BookingVehicleCatalog, BookingVehicles, CreatedOnlineBooking, GeocodedAddress, OnlineBooking, PricedCatalogTire, PricedOffer } from '@lugsy/contracts';
import { hasCardForm, mountCardForm, type CardForm, type CardFormSetup } from '@lugsy/payments-adapter/browser';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';
import { TireImage } from './ProductArt';
import {
  STEPS,
  countdown,
  failureText,
  groupWindows,
  money,
  readEmail,
  readPhone,
  readTireSize,
  refusal,
  windowText,
  type DayOfWindows,
  type Step,
} from './logic';

/*
 * A company's booking site: the customer picks their vehicle (or types the tire size) and the tires that
 * fit, gives the address, picks a time,
 * leaves their details and saves a card (saved, not charged). The time is held while they do the card.
 * Shown only when the company has the booking_site flag on; the API flow underneath works either way.
 * The card form is the payment provider's own, behind the payments adapter (ADR 0030): card details go
 * from it to the provider, never to LUGSY. The test provider (staging) has no form: a button saves a
 * pretend card instead.
 */

type Site = BookingSite;
type Offers = BookingOffers;
type Offer = PricedOffer;
type Catalog = BookingVehicleCatalog;
type Level = BookingVehicles['level'];
type Option = BookingVehicles['options'][number];

/** A tire the customer can pick: one of the company's own offers, or a catalog tire for their vehicle (ADR 0035). */
interface Choice {
  key: string;
  brand: string;
  model: string;
  size: string;
  season: string;
  /** Load index and speed rating, like 102H, where known. */
  spec: string | null;
  /** Treadwear, traction and temperature grades, like 700 A B, where known. */
  utqg: string | null;
  /** The catalog's photo; null shows a drawing instead. */
  imageUrl: string | null;
  featured: boolean;
  unitPriceCents: number;
  lines: Offer['lines'];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  pick: { offerId: string } | { catalogTire: { productId: string; vehicleId: string } };
}
const fromOffer = (o: Offer): Choice => ({ ...o, key: o.offerId, spec: null, utqg: null, imageUrl: null, featured: false, pick: { offerId: o.offerId } });
const fromCatalog = (t: PricedCatalogTire, vehicleId: string): Choice => ({
  ...t,
  key: t.productId,
  spec: t.loadIndex !== null && t.speedRating ? `${t.loadIndex}${t.speedRating}` : null,
  pick: { catalogTire: { productId: t.productId, vehicleId } },
});
/** The same tire in a fresh catalog (prices may have changed), wherever its size sits. */
const findChoice = (c: Catalog, key: string | undefined): Choice | null => {
  if (!key) return null;
  for (const size of c.sizes) {
    const t = size.tires.find((x) => x.productId === key);
    if (t) return fromCatalog(t, c.vehicle.id);
  }
  return null;
};
const sizeLabel = (s: Catalog['sizes'][number], staggered: boolean) => (staggered ? (s.position === 'rear' ? 'Rear' : 'Front') : s.oe ? 'Factory size' : 'Also fits');
const LEVELS: Level[] = ['year', 'make', 'model', 'trim'];
const LEVEL_LABEL: Record<Level, string> = { year: 'Year', make: 'Make', model: 'Model', trim: 'Trim' };
type Created = CreatedOnlineBooking;
type Status = OnlineBooking;
type Located = GeocodedAddress;

interface Saved {
  bookingId: string;
  clientSecret: string | null;
  provider: string | null;
  publicKey?: string | null;
  account?: string | null;
  summary: Summary;
}
interface Summary {
  tire: string;
  count: number;
  window: { start: string; end: string };
  address: string;
  totalCents: number;
  textUpdates: boolean;
  email: boolean;
}

const storageKey = (slug: string) => `lugsy.booking.${slug}`;
const store = {
  read(slug: string): Saved | null {
    try {
      const raw = sessionStorage.getItem(storageKey(slug));
      return raw ? (JSON.parse(raw) as Saved) : null;
    } catch {
      return null;
    }
  },
  write(slug: string, v: Saved | null) {
    try {
      if (v) sessionStorage.setItem(storageKey(slug), JSON.stringify(v));
      else sessionStorage.removeItem(storageKey(slug));
    } catch {
      /* private mode: the booking still works, it just cannot survive a reload */
    }
  },
};

const codeOf = (e: unknown) => (e instanceof LugsyApiError ? e.code : undefined);
const messageOf = (e: unknown, fallback: string) => {
  if (e instanceof LugsyApiError) return e.problem?.detail ? `${e.problem.title}. ${e.problem.detail}` : (e.problem?.title ?? fallback);
  return 'No connection. Check your internet and try again.';
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const YEARS = Array.from({ length: 2027 - 1990 + 1 }, (_, i) => 2027 - i);

export function Booking({ slug, client, demo }: { slug: string; client: LugsyClient; demo: boolean }) {
  const [site, setSite] = useState<{ kind: 'loading' } | { kind: 'missing' } | { kind: 'offline' } | { kind: 'ready'; site: Site }>({ kind: 'loading' });
  const [step, setStep] = useState<Step>('vehicle');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [vehicle, setVehicle] = useState({ year: '', make: '', model: '', size: '' });
  const [count, setCount] = useState(4);
  const [offers, setOffers] = useState<Offers | null>(null);
  const [offer, setOffer] = useState<Choice | null>(null);
  // Vehicle search (ADR 0035): the picker's lists and picks, and what fits the picked vehicle.
  const [mode, setMode] = useState<'vehicle' | 'size'>('size');
  const [lists, setLists] = useState<Partial<Record<Level, Option[]>>>({});
  const [picked, setPicked] = useState<Partial<Record<Level, string>>>({});
  const [loadingLevel, setLoadingLevel] = useState<Level | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [sizeIndex, setSizeIndex] = useState(0);
  const [address, setAddress] = useState({ line1: '', line2: '', city: '', region: '', postalCode: '', siteNotes: '' });
  const [located, setLocated] = useState<Located | null>(null);
  const [days, setDays] = useState<DayOfWindows[] | null>(null);
  const [day, setDay] = useState(0);
  const [slot, setSlot] = useState<{ start: string; end: string } | null>(null);
  const [contact, setContact] = useState({ name: '', phone: '', email: '', textUpdates: false, marketingOk: false });
  const [held, setHeld] = useState<{ booking: Created | Status; saved: Saved } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const createKey = useRef<{ payload: string; key: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  // The company, and a booking this tab already started (a reload during the card step).
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const s = await client.call('getBookingSite', { params: { slug } });
        if (!live) return;
        setSite({ kind: 'ready', site: s });
        if (s.vehicleSearch) setMode('vehicle');
        document.title = `Book tires · ${s.name}`;
        const saved = store.read(slug);
        if (!saved) return;
        const b = await client.call('getOnlineBooking', { params: { slug, bookingId: saved.bookingId } }).catch(() => null);
        if (!live || !b) return;
        if (b.status === 'confirmed') {
          setHeld({ booking: b, saved });
          setStep('done');
        } else if (b.status === 'awaiting_card' && saved.clientSecret) {
          setHeld({ booking: b, saved });
          setStep('card');
        } else store.write(slug, null);
      } catch (e) {
        if (!live) return;
        setSite(e instanceof LugsyApiError && e.status === 404 ? { kind: 'missing' } : { kind: 'offline' });
      }
    })();
    return () => {
      live = false;
    };
  }, [client, slug]);

  // A clock for the hold's countdown, only while a time is held.
  useEffect(() => {
    if (step !== 'card') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [step]);

  // Moving between steps: start at the top and put focus on the step's heading for screen readers.
  useEffect(() => {
    window.scrollTo({ top: 0 });
    heading.current?.focus({ preventScroll: true });
  }, [step]);

  const s = site.kind === 'ready' ? site.site : null;
  const sizeTab = mode === 'vehicle' ? (catalog?.sizes[sizeIndex] ?? null) : null;
  const size = mode === 'vehicle' ? (sizeTab?.size ?? null) : readTireSize(vehicle.size);
  const choices: Choice[] = mode === 'vehicle' ? (sizeTab && catalog ? sizeTab.tires.map((t) => fromCatalog(t, catalog.vehicle.id)) : []) : (offers?.items.map(fromOffer) ?? []);
  const vehicleId = picked.trim ? (lists.trim?.find((o) => o.value === picked.trim)?.vehicleId ?? null) : null;

  // The picker's first list, once the site says it searches by vehicle.
  useEffect(() => {
    if (mode === 'vehicle' && s?.vehicleSearch && !lists.year && loadingLevel === null) void loadLevel('year', {});
  }, [mode, s?.vehicleSearch]);
  const timeZone = s?.timeZone ?? 'UTC';

  function go(next: Step, message: string | null = null) {
    setNotice(message);
    setStep(next);
  }

  async function act(fn: () => Promise<void>, fallback = 'Something went wrong. Please try again.') {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      const r = refusal(codeOf(e), messageOf(e, fallback));
      if (r.backTo) await reload(r.backTo);
      go(r.backTo ?? step, r.message);
    } finally {
      setBusy(false);
    }
  }

  /** Fresh data for the step the customer is sent back to. */
  async function reload(to: Step) {
    if (to === 'tires' && mode === 'vehicle' && catalog) {
      const c = await loadCatalog(catalog.vehicle.id, count).catch(() => null);
      if (c) setOffer((cur) => findChoice(c, cur?.key));
    } else if (to === 'tires' && size) {
      const o = await client.call('listBookingOffers', { params: { slug }, query: { size, count } }).catch(() => null);
      if (o) {
        setOffers(o);
        setOffer((cur) => {
          const found = o.items.find((i) => i.offerId === cur?.key);
          return found ? fromOffer(found) : null;
        });
      }
    }
    if (to === 'time') {
      setSlot(null);
      await loadWindows().catch(() => undefined);
    }
  }

  async function loadWindows() {
    const w = await client.call('listBookingWindows', { params: { slug }, query: { ...(size ? { size } : {}), days: Math.min(14, s?.horizonDays ?? 7) } });
    const grouped = groupWindows(w.windows, w.timeZone, Date.now());
    setDays(grouped);
    setDay(0);
  }

  // The vehicle picker -------------------------------------------------

  async function loadLevel(level: Level, sel: Partial<Record<Level, string>>) {
    setLoadingLevel(level);
    try {
      const query = { ...(sel.year ? { year: Number(sel.year) } : {}), ...(sel.make ? { make: sel.make } : {}), ...(sel.model ? { model: sel.model } : {}) };
      const r = await client.call('listBookingVehicles', { params: { slug }, query });
      setLists((cur) => ({ ...cur, [r.level]: r.options }));
      // A model with one trim needs no choice.
      if (r.level === 'trim' && r.options.length === 1) setPicked((cur) => ({ ...cur, trim: r.options[0]!.value }));
    } catch (e) {
      setNotice(messageOf(e, 'We could not load the vehicle list.'));
    } finally {
      setLoadingLevel(null);
    }
  }

  /** Picks a value at one level; everything below it is cleared and the next list loads. */
  function choose(level: Level, value: string) {
    const i = LEVELS.indexOf(level);
    const next: Partial<Record<Level, string>> = {};
    for (const l of LEVELS.slice(0, i)) if (picked[l]) next[l] = picked[l];
    if (value) next[level] = value;
    setPicked(next);
    setLists((cur) => Object.fromEntries(Object.entries(cur).filter(([l]) => LEVELS.indexOf(l as Level) <= i)));
    setCatalog(null);
    setOffer(null);
    setNotice(null);
    const after = LEVELS[i + 1];
    if (value && after) void loadLevel(after, next);
  }

  async function loadCatalog(id: string, n: number): Promise<Catalog> {
    let c = await client.call('getBookingVehicleCatalog', { params: { slug, vehicleId: id }, query: { count: n } });
    // Front and rear tires differ: they go on by the axle, two at a time.
    if (c.vehicle.staggered && n > 2) {
      setCount(2);
      c = await client.call('getBookingVehicleCatalog', { params: { slug, vehicleId: id }, query: { count: 2 } });
    }
    setCatalog(c);
    return c;
  }

  // Step handlers -----------------------------------------------------

  const vehicleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'vehicle') {
      if (!vehicleId) return setNotice('Pick the year, make, model and trim of your vehicle.');
      void act(async () => {
        const c = await loadCatalog(vehicleId, count);
        setSizeIndex(0);
        setOffer((cur) => findChoice(c, cur?.key));
        go('tires');
      });
      return;
    }
    if (!size) return setNotice('Enter the tire size from the side of your tire, like 225/65R17.');
    void act(async () => {
      const o = await client.call('listBookingOffers', { params: { slug }, query: { size, count } });
      setOffers(o);
      setOffer((cur) => {
        const found = o.items.find((i) => i.offerId === cur?.key);
        return found ? fromOffer(found) : null;
      });
      go('tires');
    });
  };

  const addressSubmit = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      const where = await client.call('geocodeBookingAddress', {
        params: { slug },
        query: { line1: address.line1, ...(address.line2.trim() ? { line2: address.line2 } : {}), city: address.city, region: address.region, postalCode: address.postalCode, country: 'US' },
      });
      if (!where.inServiceArea) {
        setLocated(null);
        setNotice(`Sorry, ${s?.name ?? 'this company'} does not come out to that address yet.`);
        return;
      }
      setLocated(where);
      await loadWindows();
      go('time');
    }, 'We could not check that address.');
  };

  const phone = readPhone(contact.phone);
  const email = readEmail(contact.email);

  const detailsSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!offer || !slot || !located || !size) return go('vehicle');
    if (!phone) return setNotice('Enter a mobile number we can reach you on, like (813) 555-0142.');
    if (email === null) return setNotice('That email address does not look right.');
    const v = catalog && mode === 'vehicle' ? catalog.vehicle : null;
    const body = {
      ...offer.pick,
      tireCount: count,
      vehicle: v
        ? { year: v.year, make: v.make, model: v.model, trim: v.trim, tireSize: size }
        : { ...(vehicle.year ? { year: Number(vehicle.year) } : {}), make: vehicle.make.trim(), model: vehicle.model.trim(), tireSize: size },
      location: {
        address: { line1: address.line1.trim(), ...(address.line2.trim() ? { line2: address.line2.trim() } : {}), city: address.city.trim(), region: address.region.trim(), postalCode: address.postalCode.trim(), country: 'US' },
        lat: located.lat,
        lng: located.lng,
        ...(address.siteNotes.trim() ? { siteNotes: address.siteNotes.trim() } : {}),
      },
      window: slot,
      contact: { name: contact.name.trim(), phone, ...(email ? { email } : {}), textUpdates: contact.textUpdates },
      marketingOk: Boolean(email) && contact.marketingOk,
      quotedTotalCents: offer.totalCents,
    };
    // A retry of the same booking reuses its key, so a lost answer never holds two times.
    const payload = JSON.stringify(body);
    if (createKey.current?.payload !== payload) createKey.current = { payload, key: crypto.randomUUID() };
    const idempotencyKey = createKey.current.key;
    void act(async () => {
      const created = await client.call('createOnlineBooking', { params: { slug }, body, idempotencyKey });
      const saved: Saved = {
        bookingId: created.id,
        clientSecret: created.cardSetup?.clientSecret ?? null,
        provider: created.cardSetup?.provider ?? null,
        publicKey: created.cardSetup?.publicKey ?? null,
        account: created.cardSetup?.account ?? null,
        summary: { tire: `${offer.brand} ${offer.model}`, count, window: created.window, address: `${body.location.address.line1}, ${body.location.address.city}`, totalCents: created.totalCents, textUpdates: contact.textUpdates, email: Boolean(email) },
      };
      store.write(slug, saved);
      setHeld({ booking: created, saved });
      setFailed(null);
      setNow(Date.now());
      if (created.status === 'confirmed') go('done');
      else go('card');
    }, 'We could not hold that time.');
  };

  /** After the card is saved: books the job. The provider may take a moment to report the card, so it asks a few times. */
  async function finish(saved: Saved) {
    const id = saved.bookingId;
    let result: Status | null = null;
    for (let attempt = 0; attempt < 6 && !result; attempt += 1) {
      try {
        result = await client.call('confirmOnlineBooking', { params: { slug, bookingId: id }, idempotencyKey: `confirm-${id}-${attempt}` });
      } catch (e) {
        if (codeOf(e) !== 'booking.card_incomplete' || attempt === 5) throw e;
        await sleep(1000 * (attempt + 1));
      }
    }
    if (!result) return;
    setHeld({ booking: result, saved });
    if (result.status === 'confirmed') {
      go('done');
    } else {
      store.write(slug, null);
      setFailed(failureText(result.failureCode));
    }
  }

  const saveTestCard = () =>
    void act(async () => {
      if (!held?.saved.clientSecret) return;
      const id = held.saved.bookingId;
      await client.call('completeTestCard', { params: { slug, bookingId: id }, body: { clientSecret: held.saved.clientSecret }, idempotencyKey: `test-card-${id}` });
      await finish(held.saved);
    }, 'The card could not be saved.');

  const saveCard = (form: CardForm) =>
    void act(async () => {
      if (!held) return;
      const r = await form.submit();
      if (!r.ok) {
        setNotice(r.message);
        return;
      }
      await finish(held.saved);
    }, 'The card could not be saved.');

  const startOver = () => {
    store.write(slug, null);
    setHeld(null);
    setFailed(null);
    setSlot(null);
    createKey.current = null;
    void act(async () => {
      await loadWindows();
      go('time');
    });
  };

  // Rendering ---------------------------------------------------------

  if (site.kind === 'loading') return <Shell name="" demo={demo}><div className="card center"><span className="spinner" aria-label="Loading" /></div></Shell>;
  if (site.kind === 'missing') {
    return (
      <Shell name="Online booking" demo={demo}>
        <div className="card hero"><h1>There is no booking page here</h1><p className="muted">Check the address you were given, or contact the company directly.</p></div>
      </Shell>
    );
  }
  if (site.kind === 'offline' || !s) {
    return (
      <Shell name="Online booking" demo={demo}>
        <div className="card hero"><h1>We can’t reach the booking system</h1><p className="muted">Check your connection and reload the page.</p></div>
      </Shell>
    );
  }
  if (!s.website || !s.accepting) {
    return (
      <Shell name={s.name} demo={demo}>
        <div className="card hero">
          <h1>{s.website ? 'Not taking online bookings right now' : 'Online booking is coming soon'}</h1>
          <p className="muted">Please contact {s.name} directly to book.</p>
        </div>
      </Shell>
    );
  }

  const index = STEPS.findIndex((x) => x.key === step);
  const left = held && 'expiresAt' in held.booking && held.booking.status === 'awaiting_card' ? countdown(held.booking.expiresAt, now) : null;

  return (
    <Shell
      name={s.name}
      demo={demo}
      nav={
        step === 'done' ? undefined : (
          <ol className="stepper" aria-label="Booking steps">
            {STEPS.map((x, i) => (
              <li key={x.key} className={i < index ? 'past' : i === index ? 'now' : ''} aria-current={i === index ? 'step' : undefined}>
                <span className="bar" aria-hidden />
                <span className="lbl">{x.label}</span>
              </li>
            ))}
          </ol>
        )
      }
    >
      <section className="card hero book">
        {notice && <p className="notice" role="alert">{notice}</p>}

        {step === 'vehicle' && (
          <form onSubmit={vehicleSubmit} noValidate>
            <h1 ref={heading} tabIndex={-1}>Book tires, fitted where you are</h1>
            {mode === 'vehicle' ? (
              <>
                <p className="muted">Tell us your vehicle and we’ll show the tires that fit. We come to your home or work and fit them on the spot.</p>
                <div className="pick">
                  {LEVELS.map((level, i) => {
                    const options = lists[level];
                    const ready = i === 0 || Boolean(picked[LEVELS[i - 1]!]);
                    const loading = loadingLevel === level;
                    return (
                      <Field key={level} label={LEVEL_LABEL[level]}>
                        <select value={picked[level] ?? ''} disabled={!ready || !options || loading} aria-busy={loading} onChange={(e) => choose(level, e.target.value)}>
                          <option value="">{loading ? 'Loading…' : !ready ? `Pick ${LEVEL_LABEL[LEVELS[i - 1]!].toLowerCase()} first` : `Choose ${LEVEL_LABEL[level].toLowerCase()}`}</option>
                          {options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </Field>
                    );
                  })}
                </div>
                <button type="button" className="btn link" onClick={() => { setMode('size'); setNotice(null); }}>I know my tire size</button>
              </>
            ) : (
              <>
                <p className="muted">We come to your home or work and fit new tires on the spot.</p>
                <div className="row3">
                  <Field label="Year">
                    <select value={vehicle.year} onChange={(e) => setVehicle({ ...vehicle, year: e.target.value })}>
                      <option value="">Any</option>
                      {YEARS.map((y) => <option key={y} value={y}>{y}</option>)}
                    </select>
                  </Field>
                  <Field label="Make"><input required autoComplete="off" value={vehicle.make} placeholder="Toyota" maxLength={60} onChange={(e) => setVehicle({ ...vehicle, make: e.target.value })} /></Field>
                  <Field label="Model"><input required autoComplete="off" value={vehicle.model} placeholder="RAV4" maxLength={60} onChange={(e) => setVehicle({ ...vehicle, model: e.target.value })} /></Field>
                </div>
                <Field label="Tire size" hint={size ? `We read that as ${size}.` : 'Printed on the side of your tire, like 225/65R17.'}>
                  <input required inputMode="text" autoCapitalize="characters" autoComplete="off" value={vehicle.size} placeholder="225/65R17" aria-invalid={vehicle.size !== '' && !size} onChange={(e) => setVehicle({ ...vehicle, size: e.target.value })} />
                </Field>
                <SizeHint />
                {s.vehicleSearch && <button type="button" className="btn link" onClick={() => { setMode('vehicle'); setNotice(null); }}>Look up by vehicle instead</button>}
              </>
            )}
            <fieldset className="field">
              <legend>How many tires?</legend>
              <div className="chips">
                {[1, 2, 3, 4].map((n) => (
                  <button key={n} type="button" className={`chip${count === n ? ' on' : ''}`} aria-pressed={count === n} onClick={() => setCount(n)}>{n}</button>
                ))}
              </div>
            </fieldset>
            <Actions busy={busy} disabled={mode === 'vehicle' ? !vehicleId : !vehicle.make.trim() || !vehicle.model.trim() || !size} label="See tires" />
          </form>
        )}

        {step === 'tires' && (mode === 'vehicle' ? catalog : offers) && (
          <div>
            <h1 ref={heading} tabIndex={-1}>{catalog && mode === 'vehicle' ? `Tires for your ${catalog.vehicle.year} ${catalog.vehicle.make} ${catalog.vehicle.model}` : 'Pick your tires'}</h1>
            <p className="muted">
              {count} × {size}{catalog && mode === 'vehicle' ? ` · ${catalog.vehicle.trim}` : ''}. Prices include fitting, valves, disposal of the old tires and the mobile visit.
            </p>
            {catalog && mode === 'vehicle' && catalog.sizes.length > 1 && (
              <>
                <div className="size-tabs" role="radiogroup" aria-label="Tire size">
                  {catalog.sizes.map((t, i) => (
                    <button key={`${t.position}-${t.size}`} type="button" role="radio" aria-checked={sizeIndex === i} className={`size-tab${sizeIndex === i ? ' on' : ''}`} onClick={() => { setSizeIndex(i); setOffer(null); }}>
                      <span className="size-tab-k">{sizeLabel(t, catalog.vehicle.staggered)}</span>
                      <span className="size-tab-v">{t.size}</span>
                    </button>
                  ))}
                </div>
                {catalog.vehicle.staggered && <p className="hint">Your front and rear tires are different sizes. Book each axle on its own.</p>}
              </>
            )}
            {catalog?.sample && mode === 'vehicle' && <p className="demo-hint">Sample catalog: real tires with researched prices. Final prices are set when the catalog goes live.</p>}
            {choices.length === 0 ? (
              <div className="empty">
                <p><strong>No tires in {size} online right now.</strong></p>
                <p className="muted">{mode === 'vehicle' ? 'Try another size above, or contact' : 'Check the size, or contact'} {s.name} and they can order them for you.</p>
              </div>
            ) : (
              <div className="options" role="radiogroup" aria-label="Tires">
                {choices.map((o) => (
                  <button key={o.key} type="button" role="radio" aria-checked={offer?.key === o.key} className={`option${offer?.key === o.key ? ' on' : ''}`} onClick={() => setOffer(o)}>
                    <TireImage imageUrl={o.imageUrl} season={o.season} label={`${o.brand} ${o.model}`} size={44} />
                    <span className="opt-main">
                      <span className="opt-title">{o.brand} {o.model}{o.featured && <span className="badge-rec">Recommended</span>}</span>
                      <span className="opt-sub">{[SEASON[o.season] ?? o.season, o.spec, `${money(o.unitPriceCents, s.currency)} a tire`].filter(Boolean).join(' · ')}</span>
                    </span>
                    <span className="opt-price">{money(o.totalCents, s.currency)}<small>total</small></span>
                  </button>
                ))}
              </div>
            )}
            {offer && (
              <div className="picked" aria-live="polite">
                <TireImage imageUrl={offer.imageUrl} season={offer.season} label={`${offer.brand} ${offer.model}`} size={92} />
                <div>
                  <p className="picked-name">{offer.brand} {offer.model}</p>
                  <dl className="specs">
                    <div><dt>Size</dt><dd>{offer.size}</dd></div>
                    <div><dt>Season</dt><dd>{SEASON[offer.season] ?? offer.season}</dd></div>
                    {offer.spec && <div><dt>Load and speed</dt><dd>{offer.spec}</dd></div>}
                    {offer.utqg && <div><dt>Treadwear grade</dt><dd>{offer.utqg}</dd></div>}
                  </dl>
                </div>
              </div>
            )}
            {offer && <Breakdown offer={offer} currency={s.currency} />}
            <Actions busy={busy} disabled={!offer} label="Continue" onNext={() => go('address')} onBack={() => go('vehicle')} />
          </div>
        )}

        {step === 'address' && (
          <form onSubmit={addressSubmit} noValidate>
            <h1 ref={heading} tabIndex={-1}>Where is the vehicle?</h1>
            <p className="muted">Your driveway, a parking lot or your workplace: anywhere with room to work beside the car.</p>
            <Field label="Street address"><input required autoComplete="address-line1" value={address.line1} maxLength={120} onChange={(e) => setAddress({ ...address, line1: e.target.value })} /></Field>
            <Field label="Apartment, suite or building" optional><input autoComplete="address-line2" value={address.line2} maxLength={120} onChange={(e) => setAddress({ ...address, line2: e.target.value })} /></Field>
            <div className="row3 addr">
              <Field label="City"><input required autoComplete="address-level2" value={address.city} maxLength={80} onChange={(e) => setAddress({ ...address, city: e.target.value })} /></Field>
              <Field label="State"><input required autoComplete="address-level1" value={address.region} maxLength={40} placeholder="FL" onChange={(e) => setAddress({ ...address, region: e.target.value })} /></Field>
              <Field label="ZIP"><input required autoComplete="postal-code" inputMode="numeric" value={address.postalCode} maxLength={12} onChange={(e) => setAddress({ ...address, postalCode: e.target.value })} /></Field>
            </div>
            <Field label="Notes for the technician" optional hint="Gate code, which parking spot, anything that helps them find the car.">
              <textarea rows={2} value={address.siteNotes} maxLength={500} onChange={(e) => setAddress({ ...address, siteNotes: e.target.value })} />
            </Field>
            {demo && <p className="demo-hint">Demo: any address with a Tampa ZIP code (335xx or 336xx) is in the service area.</p>}
            <Actions busy={busy} disabled={!address.line1.trim() || !address.city.trim() || !address.region.trim() || !address.postalCode.trim()} label="Find times" onBack={() => go('tires')} />
          </form>
        )}

        {step === 'time' && (
          <div>
            <h1 ref={heading} tabIndex={-1}>When suits you?</h1>
            <p className="muted">The technician arrives during the window you pick. Times are {zoneName(timeZone)}.</p>
            {days === null ? (
              <div className="center"><span className="spinner" aria-label="Loading times" /></div>
            ) : days.length === 0 ? (
              <div className="empty"><p><strong>No times left in the next {s.horizonDays} days.</strong></p><p className="muted">Contact {s.name} and they will find you a time.</p></div>
            ) : (
              <>
                <div className="days" role="tablist" aria-label="Day">
                  {days.map((d, i) => (
                    <button key={d.day} type="button" role="tab" aria-selected={day === i} className={`day${day === i ? ' on' : ''}`} onClick={() => setDay(i)}>
                      <span className="day-w">{d.short}</span>
                      <span className="day-d">{d.day.slice(8).replace(/^0/, '')}</span>
                    </button>
                  ))}
                </div>
                <p className="day-label">{days[day]?.label}</p>
                <div className="slots" role="radiogroup" aria-label={`Times on ${days[day]?.label ?? ''}`}>
                  {days[day]?.windows.map((w) => (
                    <button key={w.start} type="button" role="radio" aria-checked={slot?.start === w.start} className={`slot${slot?.start === w.start ? ' on' : ''}`} onClick={() => setSlot({ start: w.start, end: w.end })}>{w.label}</button>
                  ))}
                </div>
              </>
            )}
            <Actions busy={busy} disabled={!slot} label="Continue" onNext={() => go('details')} onBack={() => go('address')} />
          </div>
        )}

        {step === 'details' && offer && slot && (
          <form onSubmit={detailsSubmit} noValidate>
            <h1 ref={heading} tabIndex={-1}>Your details</h1>
            <Field label="Name"><input required autoComplete="name" value={contact.name} maxLength={120} onChange={(e) => setContact({ ...contact, name: e.target.value })} /></Field>
            <Field label="Mobile number" hint="So the technician can reach you on the day.">
              <input required type="tel" autoComplete="tel" value={contact.phone} aria-invalid={contact.phone !== '' && !phone} onChange={(e) => setContact({ ...contact, phone: e.target.value })} />
            </Field>
            <Field label="Email" optional hint="For your receipt.">
              <input type="email" autoComplete="email" value={contact.email} aria-invalid={email === null} onChange={(e) => setContact({ ...contact, email: e.target.value })} />
            </Field>
            <label className="check">
              <input type="checkbox" checked={contact.textUpdates} onChange={(e) => setContact({ ...contact, textUpdates: e.target.checked })} />
              <span><strong>Text me updates about this booking</strong><br /><span className="muted">Confirmation, when the technician is on the way, and when it’s done. Message and data rates may apply.</span></span>
            </label>
            {email && (
              <label className="check">
                <input type="checkbox" checked={contact.marketingOk} onChange={(e) => setContact({ ...contact, marketingOk: e.target.checked })} />
                <span>Email me occasional offers from {s.name}</span>
              </label>
            )}
            <dl className="summary">
              <div><dt>Tires</dt><dd>{count} × {offer.brand} {offer.model}</dd></div>
              <div><dt>Where</dt><dd>{address.line1}, {address.city}</dd></div>
              <div><dt>When</dt><dd>{windowText(slot, timeZone, Date.now())}</dd></div>
              <div className="total"><dt>Total</dt><dd>{money(offer.totalCents, s.currency)}</dd></div>
            </dl>
            <p className="fine">Next you’ll save a card. It is not charged now: you pay after the tires are fitted.</p>
            <Actions busy={busy} disabled={!contact.name.trim() || !phone || email === null} label="Hold this time" onBack={() => go('time')} />
          </form>
        )}

        {step === 'card' && held && (
          <div>
            <h1 ref={heading} tabIndex={-1}>{failed ? 'Not booked' : 'Save a card to finish'}</h1>
            {failed ? (
              <>
                <p className="muted">{failed}</p>
                <Actions busy={busy} label="Pick a new time" onNext={startOver} />
              </>
            ) : left === null ? (
              <>
                <p className="muted">{failureText('expired')}</p>
                <Actions busy={busy} label="Pick a new time" onNext={startOver} />
              </>
            ) : (
              <>
                <p className="hold" aria-live="off">
                  <span>We’re holding <strong>{windowText(held.saved.summary.window, timeZone, now)}</strong> for you</span>
                  <span className="clock" aria-label={`${left} minutes left`}>{left}</span>
                </p>
                <p className="muted">Your card will be saved, not charged. You pay {money(held.saved.summary.totalCents, s.currency)} after the tires are fitted.</p>
                {held.saved.clientSecret && hasCardForm({ provider: held.saved.provider ?? '', publicKey: held.saved.publicKey ?? null }) ? (
                  <CardBox
                    setup={{ provider: held.saved.provider!, clientSecret: held.saved.clientSecret, publicKey: held.saved.publicKey ?? null, account: held.saved.account ?? null }}
                    busy={busy}
                    onSave={saveCard}
                  />
                ) : held.saved.provider === 'test' ? (
                  <div className="testcard">
                    <p className="testcard-tag">Test payments</p>
                    <p>This site uses the test payment provider, so no card details are asked for and no money moves. The button saves a pretend card.</p>
                    <button type="button" className="btn primary wide" disabled={busy} onClick={saveTestCard}>{busy ? 'Saving…' : 'Save test card and book'}</button>
                  </div>
                ) : (
                  <div className="empty">
                    <p><strong>Card payments are not set up on this site yet.</strong></p>
                    <p className="muted">Your time is held for a few minutes. Contact {s.name} to finish booking.</p>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {step === 'done' && held && (
          <div className="done">
            <span className="tick" aria-hidden>✓</span>
            <h1 ref={heading} tabIndex={-1}>You’re booked</h1>
            <p className="when big">{windowText(held.saved.summary.window, timeZone, Date.now())}</p>
            <dl className="summary">
              <div><dt>Tires</dt><dd>{held.saved.summary.count} × {held.saved.summary.tire}</dd></div>
              <div><dt>Where</dt><dd>{held.saved.summary.address}</dd></div>
              <div className="total"><dt>You pay after fitting</dt><dd>{money(held.saved.summary.totalCents, s.currency)}</dd></div>
            </dl>
            <p className="muted">
              {held.saved.summary.textUpdates
                ? 'We’ll text you a link to follow your technician on the day.'
                : held.saved.summary.email
                  ? 'We’ll email you a link to follow your technician on the day.'
                  : `${s.name} will call you if anything changes.`}
            </p>
            <button
              type="button"
              className="btn link"
              onClick={() => {
                store.write(slug, null);
                location.reload();
              }}
            >
              Book another vehicle
            </button>
          </div>
        )}
      </section>

      <footer className="foot">
        {demo ? 'A demo company: nothing is really booked and no card is used.' : 'Card details go to the payment provider, never to us.'}
        <br />
        Powered by LUGSY
      </footer>
    </Shell>
  );
}

/** The payment provider's card form, mounted into the page, and the button that saves the card. */
function CardBox({ setup, busy, onSave }: { setup: CardFormSetup; busy: boolean; onSave: (form: CardForm) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<CardForm | null>(null);
  const [state, setState] = useState({ ready: false, complete: false });
  const [error, setError] = useState<string | null>(null);
  const { provider, clientSecret, publicKey, account } = setup;

  useEffect(() => {
    let live = true;
    let mounted: CardForm | null = null;
    if (!box.current) return;
    mountCardForm(box.current, { provider, clientSecret, publicKey, account }, { primaryColor: '#0750c6', fontFamily: 'Inter, system-ui, sans-serif', radius: '12px' })
      .then((f) => {
        if (!live) return f.destroy();
        mounted = f;
        setForm(f);
        f.onChange(setState);
      })
      .catch(() => live && setError('The card form could not load. Check your connection and reload the page.'));
    return () => {
      live = false;
      mounted?.destroy();
    };
  }, [provider, clientSecret, publicKey, account]);

  return (
    <div className="cardform">
      {error && <p className="notice" role="alert">{error}</p>}
      {!state.ready && !error && <div className="center small-pad"><span className="spinner" aria-label="Loading the card form" /></div>}
      <div ref={box} className="cardform-box" />
      <button type="button" className="btn primary wide" disabled={busy || !form || !state.complete} onClick={() => form && onSave(form)}>
        {busy ? 'Saving…' : 'Save card and book'}
      </button>
      <p className="fine">Your card details go straight to our payment provider. We never see or store them.</p>
    </div>
  );
}

const SEASON: Record<string, string> = { all_season: 'All-season', all_weather: 'All-weather', summer: 'Summer', winter: 'Winter', all_terrain: 'All-terrain' };

function zoneName(timeZone: string) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'long' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value;
  return name ? `in ${name.replace(/ (Standard|Daylight) /, ' ')}` : `in ${timeZone}`;
}

function Shell({ name, demo, nav, children }: { name: string; demo: boolean; nav?: ReactNode; children: ReactNode }) {
  return (
    <main className="page">
      <header className={`top${nav ? ' with-nav' : ''}`}>
        <div className="top-row">
          <span className="brand">{name}</span>
          {demo && <span className="tag">Demo</span>}
        </div>
        {nav}
      </header>
      {children}
    </main>
  );
}

function Field({ label, hint, optional, children }: { label: string; hint?: string; optional?: boolean; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}{optional && <span className="opt"> (optional)</span>}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

function Actions({ busy, disabled, label, onNext, onBack }: { busy: boolean; disabled?: boolean; label: string; onNext?: () => void; onBack?: () => void }) {
  return (
    <div className="actions">
      {onBack && <button type="button" className="btn ghost" onClick={onBack} disabled={busy}>Back</button>}
      <button type={onNext ? 'button' : 'submit'} className="btn primary" disabled={busy || disabled} onClick={onNext}>
        {busy ? <span className="spinner small" aria-label="Working" /> : label}
      </button>
    </div>
  );
}

function Breakdown({ offer, currency }: { offer: Choice; currency: string }) {
  const lines = useMemo(() => offer.lines.filter((l) => l.kind !== 'tax'), [offer]);
  return (
    <details className="breakdown">
      <summary>What’s included in {money(offer.totalCents, currency)}</summary>
      <table>
        <tbody>
          {lines.map((l) => (
            <tr key={l.code + l.description}><td>{l.description}{l.quantity > 1 ? ` × ${l.quantity}` : ''}</td><td>{money(l.totalCents, currency)}</td></tr>
          ))}
          <tr><td>Tax</td><td>{money(offer.taxCents, currency)}</td></tr>
          <tr className="total"><td>Total</td><td>{money(offer.totalCents, currency)}</td></tr>
        </tbody>
      </table>
    </details>
  );
}

/** Where to find the size: a tire's sidewall with the size picked out. */
function SizeHint() {
  // A shallow slice of sidewall: an arc of radius 400 across the box, with the size printed along it.
  const arc = 'M10 76 A400 400 0 0 1 310 76';
  return (
    <svg className="size-hint" viewBox="0 0 320 84" role="img" aria-label="The size is printed on the tire's sidewall, for example 225/65R17">
      <path d={arc} fill="none" stroke="var(--tire)" strokeWidth="30" strokeLinecap="round" />
      <path id="lugsy-sidewall" d="M10 80 A400 400 0 0 1 310 80" fill="none" />
      <text fontSize="10" fontWeight="600" letterSpacing="1.2" fill="#8b97a6" textAnchor="middle"><textPath href="#lugsy-sidewall" startOffset="17%">ALL SEASON</textPath></text>
      <text fontSize="14" fontWeight="700" letterSpacing="1" fill="#fff" textAnchor="middle"><textPath href="#lugsy-sidewall" startOffset="50%">225/65R17</textPath></text>
      <text fontSize="10" fontWeight="600" letterSpacing="1.2" fill="#8b97a6" textAnchor="middle"><textPath href="#lugsy-sidewall" startOffset="83%">98H</textPath></text>
      <path d="M128 30 h64" stroke="#5c9cff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
