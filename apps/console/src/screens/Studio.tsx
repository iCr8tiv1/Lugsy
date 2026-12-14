import { useEffect, useState } from 'react';
import type { ChecklistStep, RuleSet, RuleSetVersion, TireOffer } from '@lugsy/contracts';
import { CHECKLIST_PHOTO_KINDS, MEASURE_UNITS, TIRE_SIZE_PATTERN } from '@lugsy/contracts/light';
import { Loading, money, toast, useConsole, useLoad, useSave } from '../components/ui';
import { catalogUnitPrice } from '@lugsy/quote-engine';

const UNIT: Record<string, string> = { ft_lb: 'ft-lb', nm: 'N·m', psi: 'psi', kpa: 'kPa', mm: 'mm', in32: '/32"' };
const SAMPLES = [
  { label: 'Set of four, $150 tires', tirePriceCents: 15000, tireCount: 4 },
  { label: 'Pair, $120 tires', tirePriceCents: 12000, tireCount: 2 },
];
const FALLBACK: RuleSet = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 };

/**
 * Service Studio: the prices every quote is made from and the checklist technicians complete. Edits go
 * into a draft; the preview shows what customers would pay; publishing makes it the live version.
 */
export function Studio() {
  const { client, can } = useConsole();
  const list = useLoad(() => client.call('listRuleSets', {}), []);
  return (
    <div className="page">
      <h1>Prices and checklist</h1>
      <Loading state={list}>
        {() => {
          const published = list.data!.items.find((v) => v.id === list.data!.publishedId) ?? null;
          const draft = list.data!.items.find((v) => v.status === 'draft') ?? null;
          return <Editor published={published} draft={draft} editable={can('pricing.publish')} onSaved={list.reload} />;
        }}
      </Loading>
      <TireOffers />
    </div>
  );
}

const SEASONS: Record<TireOffer['season'], string> = { all_season: 'All-season', all_weather: 'All-weather', summer: 'Summer', winter: 'Winter', all_terrain: 'All-terrain' };

/**
 * The tires the company sells: what customers choose from on the booking site and what the office
 * quotes on a phone booking. Changing a price never changes a booked job (quotes copy the price).
 */
function TireOffers() {
  const { client, can, org } = useConsole();
  const [size, setSize] = useState('');
  const offers = useLoad(() => client.call('listTireOffers', { query: {} }).then((r) => r.items), []);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const edit = can('pricing.publish');
  const shown = (offers.data ?? []).filter((o) => !size.trim() || o.size.toLowerCase().includes(size.trim().toLowerCase()));
  const sizes = new Set((offers.data ?? []).filter((o) => o.active).map((o) => o.size));
  return (
    <section style={{ marginTop: 28 }}>
      <div className="head">
        <h2>Tires you sell</h2>
        <div className="row">
          <input className="input" placeholder="Filter by size" value={size} onChange={(e) => setSize(e.target.value)} style={{ width: 170 }} />
          {edit && <button className="btn primary" onClick={() => setAdding(true)}>Add a tire</button>}
        </div>
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>Customers on the booking site see the active tires in their size, priced with fitting and the visit. {offers.data ? `${sizes.size} size${sizes.size === 1 ? '' : 's'} on offer.` : ''}</p>
      {adding && <OfferForm onDone={() => { setAdding(false); offers.reload(); }} onCancel={() => setAdding(false)} />}
      <Loading state={offers}>
        {() => (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Tires you sell">
            <table>
              <thead><tr><th>Tire</th><th>Size</th><th>Season</th><th className="num">Price each</th><th>On sale</th>{edit && <th><span className="sr">Change</span></th>}</tr></thead>
              <tbody>
                {shown.map((o) =>
                  editing === o.id ? (
                    <tr key={o.id}><td colSpan={edit ? 6 : 5}><OfferForm offer={o} onDone={() => { setEditing(null); offers.reload(); }} onCancel={() => setEditing(null)} /></td></tr>
                  ) : (
                    <tr key={o.id} className={o.active ? '' : 'muted'}>
                      <td><b>{o.brand}</b> {o.model}</td><td>{o.size}</td><td>{SEASONS[o.season]}</td>
                      <td className="num">{money(o.unitPriceCents, o.currency || org.currency)}</td>
                      <td>{o.active ? <span className="badge ok">Yes</span> : <span className="badge">No</span>}</td>
                      {edit && <td className="num"><button className="btn link small" onClick={() => setEditing(o.id)}>Edit</button></td>}
                    </tr>
                  ),
                )}
                {shown.length === 0 && <tr><td colSpan={edit ? 6 : 5} className="empty">{offers.data!.length === 0 ? 'No tires yet. Add the tires you want customers to choose from.' : 'No tire in that size.'}</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </Loading>
    </section>
  );
}

function OfferForm({ offer, onDone, onCancel }: { offer?: TireOffer; onDone: () => void; onCancel: () => void }) {
  const [f, setF] = useState({ brand: offer?.brand ?? '', model: offer?.model ?? '', size: offer?.size ?? '', season: offer?.season ?? ('all_season' as TireOffer['season']), price: offer ? (offer.unitPriceCents / 100).toFixed(2) : '', active: offer?.active ?? true });
  const create = useSave('createTireOffer');
  const update = useSave('updateTireOffer');
  const save = offer ? update : create;
  // The API's own rule for a size; flotation sizes keep their lower-case x (33x12.50R15).
  const normalSize = f.size.trim().toUpperCase().replace(/^(\d{2})X/, '$1x');
  const sizeOk = TIRE_SIZE_PATTERN.test(normalSize);
  return (
    <form className="form card" onSubmit={async (e) => {
      e.preventDefault();
      const unitPriceCents = Math.round(Number(f.price) * 100);
      const ok = offer
        ? await update.run({ params: { offerId: offer.id }, body: { version: offer.version, brand: f.brand.trim(), model: f.model.trim(), season: f.season, unitPriceCents, active: f.active } })
        : await create.run({ body: { brand: f.brand.trim(), model: f.model.trim(), size: normalSize, season: f.season, unitPriceCents } });
      if (ok) {
        toast(offer ? 'Tire saved.' : 'Tire added.');
        onDone();
      }
    }}>
      <h3>{offer ? `${offer.brand} ${offer.model} ${offer.size}` : 'New tire'}</h3>
      <div className="two">
        <label className="field">Brand<input className="input" required maxLength={60} value={f.brand} onChange={(e) => setF({ ...f, brand: e.target.value })} placeholder="Michelin" /></label>
        <label className="field">Model<input className="input" required maxLength={80} value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} placeholder="Defender2" /></label>
        <label className="field">Size<input className="input" required disabled={Boolean(offer)} value={f.size} onChange={(e) => setF({ ...f, size: e.target.value })} placeholder="225/65R17" aria-invalid={f.size !== '' && !sizeOk} /></label>
        <label className="field">Season<select className="input" value={f.season} onChange={(e) => setF({ ...f, season: e.target.value as TireOffer['season'] })}>{Object.entries(SEASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label className="field">Price each (before fitting)<input className="input" required inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} placeholder="189.00" /></label>
      </div>
      {offer && <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> On sale</label>}
      {offer && <p className="muted small" style={{ margin: 0 }}>To sell another size, add it as a new tire.</p>}
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy || (!offer && !sizeOk)}>{offer ? 'Save' : 'Add'}</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function Editor({ published, draft, editable, onSaved }: { published: RuleSetVersion | null; draft: RuleSetVersion | null; editable: boolean; onSaved: () => void }) {
  const { client } = useConsole();
  const base = draft?.rules ?? published?.rules ?? FALLBACK;
  const [rules, setRules] = useState<RuleSet>(base);
  useEffect(() => setRules(draft?.rules ?? published?.rules ?? FALLBACK), [draft?.id, draft?.version, published?.id]);
  const steps = rules.checklist?.steps ?? [];
  const create = useSave('createDraftRuleSet');
  const update = useSave('updateDraftRuleSet');
  const publish = useSave('publishRuleSet');
  const preview = useLoad(() => client.call('previewRuleSet', { body: { ruleSet: rules, samples: SAMPLES } }).catch(() => null), [JSON.stringify(rules)]);
  const dirty = JSON.stringify(rules) !== JSON.stringify(draft?.rules ?? published?.rules ?? FALLBACK);

  const cents = (k: keyof RuleSet) => ({
    value: ((rules[k] as number) / 100).toFixed(2),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setRules({ ...rules, [k]: Math.round(Number(e.target.value) * 100) }),
  });
  const setSteps = (next: ChecklistStep[]) => setRules({ ...rules, checklist: { steps: next } });

  async function saveDraft() {
    const out = draft ? await update.run({ params: { ruleSetId: draft.id }, body: { version: draft.version, rules } }) : await create.run({ body: { rules } });
    if (out) {
      toast('Draft saved. Publish it to use it for new quotes.');
      onSaved();
    }
  }

  return (
    <div className="cols">
      <section className="main">
        <div className="card">
          <div className="head">
            <h2>Prices</h2>
            <span className="muted small">{draft ? `Editing draft ${draft.number}` : published ? `Live: version ${published.number}` : 'Nothing published yet'}</span>
          </div>
          <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: '12px 0 0' }}>
            <div className="form"><div className="two">
              <label className="field">Install, per tire ({rules.currency})<input className="input" type="number" min={0} step="0.01" {...cents('installCentsPerTire')} /></label>
              <label className="field">Valve stem, per tire<input className="input" type="number" min={0} step="0.01" {...cents('valveCentsPerTire')} /></label>
              <label className="field">Old tire disposal, per tire<input className="input" type="number" min={0} step="0.01" {...cents('disposalCentsPerTire')} /></label>
              <label className="field">Mobile service fee, per job<input className="input" type="number" min={0} step="0.01" {...cents('mobileFeeCents')} /></label>
              <label className="field">Sales tax on tires and parts (%)<input className="input" type="number" min={0} max={50} step="0.01" value={(rules.taxBasisPoints / 100).toString()} onChange={(e) => setRules({ ...rules, taxBasisPoints: Math.round(Number(e.target.value) * 100) })} /></label>
              <label className="field">Quotes stay valid (days)<input className="input" type="number" min={1} max={90} value={rules.quoteValidDays} onChange={(e) => setRules({ ...rules, quoteValidDays: Number(e.target.value) })} /></label>
            </div></div>
          </fieldset>
        </div>

        <CatalogPricingCard rules={rules} editable={editable} onChange={setRules} />

        <div className="card">
          <div className="head"><h2>Checklist</h2><span className="muted small">What technicians record before a job counts as installed</span></div>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Checklist steps" style={{ marginTop: 10 }}>
            <table>
              <thead><tr><th>Step</th><th>Kind</th><th>Required</th><th><span className="sr">Remove</span></th></tr></thead>
              <tbody>
                {steps.map((s, i) => (
                  <tr key={s.key}>
                    <td>{s.label}{s.kind === 'measure' ? <span className="muted small"> · {s.min}–{s.max} {UNIT[s.unit]}</span> : null}</td>
                    <td className="muted">{s.kind === 'photo' ? `Photo (${s.photoKind.replace('_', ' ')})` : s.kind === 'measure' ? 'Measure' : s.kind === 'signature' ? 'Signature' : 'Confirm'}</td>
                    <td><input type="checkbox" aria-label={`${s.label} required`} disabled={!editable} checked={s.required} onChange={(e) => setSteps(steps.map((x, j) => (j === i ? { ...x, required: e.target.checked } : x)))} /></td>
                    <td style={{ textAlign: 'right' }}>{editable && <button className="btn link danger" onClick={() => setSteps(steps.filter((_, j) => j !== i))}>Remove</button>}</td>
                  </tr>
                ))}
                {steps.length === 0 && <tr><td colSpan={4} className="empty">No checklist: jobs can be marked installed without one.</td></tr>}
              </tbody>
            </table>
          </div>
          {editable && <AddStep existing={steps.map((s) => s.key)} onAdd={(s) => setSteps([...steps, s])} />}
        </div>
      </section>

      <section className="side">
        <h2>What customers would pay</h2>
        <div className="card">
          {preview.data ? preview.data.results.map((r) => (
            <div key={r.label} style={{ padding: '6px 0' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}><b>{r.label}</b><span className="num">{money(r.totalCents, preview.data!.currency)}</span></div>
              <div className="muted small">{money(r.subtotalCents, preview.data!.currency)} before tax, {money(r.taxCents, preview.data!.currency)} tax</div>
            </div>
          )) : <p className="muted small" style={{ margin: 0 }}>{preview.loading ? 'Working it out…' : 'Fix the values to see a preview.'}</p>}
        </div>
        {editable && (
          <div className="card form">
            <button className="btn" disabled={!dirty || create.busy || update.busy} onClick={() => void saveDraft()}>Save draft</button>
            <button className="btn primary" disabled={!draft || dirty || publish.busy} onClick={async () => {
              if (!draft) return;
              if (await publish.run({ params: { ruleSetId: draft.id }, body: { version: draft.version } })) {
                toast(`Version ${draft.number} is live. New quotes use it; booked jobs keep theirs.`);
                onSaved();
              }
            }}>Publish draft</button>
            <p className="muted small" style={{ margin: 0 }}>{dirty ? 'Save the draft before publishing.' : draft ? 'Publishing makes this the live price list and checklist.' : 'Change something to start a draft.'}</p>
            {[create.error, update.error, publish.error].filter(Boolean).map((e) => <p key={e} className="error">{e}</p>)}
          </div>
        )}
      </section>
    </div>
  );
}

const CATALOG_DEFAULT: NonNullable<RuleSet['catalog']> = { tireMarkupBp: 1500, wheelMarkupBp: 2000, rounding: 'ninety_nine', wheelInstallCentsPerWheel: 1500, featuredBrands: [] };
const ROUNDING: Record<NonNullable<RuleSet['catalog']>['rounding'], string> = { cent: 'To the cent', dollar: 'Whole dollars', ninety_nine: 'Ending in .99' };

/**
 * How the vehicle catalog is priced (ADR 0035): the catalog's list price plus a markup, rounded. Saved
 * with the price list, so a booking is always checked against the prices it was shown.
 */
function CatalogPricingCard({ rules, editable, onChange }: { rules: RuleSet; editable: boolean; onChange: (r: RuleSet) => void }) {
  const c = rules.catalog;
  const [brands, setBrands] = useState((c?.featuredBrands ?? []).join(', '));
  useEffect(() => setBrands((rules.catalog?.featuredBrands ?? []).join(', ')), [rules.catalog?.featuredBrands?.join(',')]);
  const set = (patch: Partial<NonNullable<RuleSet['catalog']>>) => onChange({ ...rules, catalog: { ...(c ?? CATALOG_DEFAULT), ...patch } });
  const pct = (k: 'tireMarkupBp' | 'wheelMarkupBp') => ({
    value: c ? (c[k] / 100).toString() : '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => set({ [k]: Math.round(Number(e.target.value) * 100) }),
  });
  const example = c ? catalogUnitPrice(15000, c.tireMarkupBp, c.rounding) : null;
  return (
    <div className="card">
      <div className="head">
        <h2>Vehicle catalog</h2>
        <span className="muted small">Customers pick their vehicle and see the tires that fit</span>
      </div>
      <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: '12px 0 0' }}>
        <label className="check-row">
          <input type="checkbox" checked={Boolean(c)} onChange={(e) => onChange(e.target.checked ? { ...rules, catalog: c ?? CATALOG_DEFAULT } : { ...rules, catalog: undefined })} />
          <span>Sell from the catalog, priced by these rules</span>
        </label>
        {c && (
          <div className="form" style={{ marginTop: 12 }}>
            <div className="two">
              <label className="field">Tire markup on list price (%)<input className="input" type="number" min={-90} max={500} step="0.5" {...pct('tireMarkupBp')} /></label>
              <label className="field">Wheel markup on list price (%)<input className="input" type="number" min={-90} max={500} step="0.5" {...pct('wheelMarkupBp')} /></label>
              <label className="field">Round prices
                <select className="input" value={c.rounding} onChange={(e) => set({ rounding: e.target.value as NonNullable<RuleSet['catalog']>['rounding'] })}>
                  {Object.entries(ROUNDING).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
              </label>
              <label className="field">Wheel fitting, per wheel ({rules.currency})
                <input className="input" type="number" min={0} step="0.01" value={(c.wheelInstallCentsPerWheel / 100).toFixed(2)} onChange={(e) => set({ wheelInstallCentsPerWheel: Math.round(Number(e.target.value) * 100) })} />
              </label>
            </div>
            <label className="field">Featured brands <span className="muted small">shown first, marked Recommended (comma between brands)</span>
              <input
                className="input"
                value={brands}
                placeholder="Michelin, Goodyear"
                onChange={(e) => {
                  setBrands(e.target.value);
                  set({ featuredBrands: e.target.value.split(',').map((b) => b.trim()).filter(Boolean).slice(0, 10) });
                }}
              />
            </label>
            {example !== null && <p className="muted small">A tire listed at {money(15000, rules.currency)} sells for {money(example, rules.currency)}.</p>}
          </div>
        )}
      </fieldset>
    </div>
  );
}

function AddStep({ existing, onAdd }: { existing: string[]; onAdd: (s: ChecklistStep) => void }) {
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<ChecklistStep['kind']>('confirm');
  const [unit, setUnit] = useState<(typeof MEASURE_UNITS)[number]>('psi');
  const [min, setMin] = useState('20');
  const [max, setMax] = useState('80');
  const [photoKind, setPhotoKind] = useState<(typeof CHECKLIST_PHOTO_KINDS)[number]>('other');
  const [error, setError] = useState<string | null>(null);
  return (
    <form className="form" style={{ marginTop: 12 }} onSubmit={(e) => {
      e.preventDefault();
      let key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^[^a-z]+/, '').slice(0, 40) || 'step';
      if (key.length < 2) key = `${key}_step`;
      for (let n = 2; existing.includes(key); n += 1) key = `${key.replace(/_\d+$/, '')}_${n}`;
      if (kind === 'measure' && !(Number(min) < Number(max))) return setError('The highest value must be above the lowest.');
      const base = { key, label: label.trim(), required: true };
      onAdd(kind === 'measure' ? { ...base, kind, unit, min: Number(min), max: Number(max) } : kind === 'photo' ? { ...base, kind, photoKind } : { ...base, kind });
      setLabel('');
      setError(null);
    }}>
      <div className="two">
        <label className="field">New step<input className="input" required maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Spare tire checked" /></label>
        <label className="field">Kind<select className="input" value={kind} onChange={(e) => setKind(e.target.value as ChecklistStep['kind'])}><option value="confirm">Confirm</option><option value="measure">Measure</option><option value="photo">Photo</option><option value="signature">Signature</option></select></label>
        {kind === 'measure' && <>
          <label className="field">Unit<select className="input" value={unit} onChange={(e) => setUnit(e.target.value as typeof unit)}>{MEASURE_UNITS.map((u) => <option key={u} value={u}>{UNIT[u]}</option>)}</select></label>
          <label className="field">Lowest<input className="input" type="number" value={min} onChange={(e) => setMin(e.target.value)} /></label>
          <label className="field">Highest<input className="input" type="number" value={max} onChange={(e) => setMax(e.target.value)} /></label>
        </>}
        {kind === 'photo' && <label className="field">Photo of<select className="input" value={photoKind} onChange={(e) => setPhotoKind(e.target.value as typeof photoKind)}>{CHECKLIST_PHOTO_KINDS.map((p) => <option key={p} value={p}>{p.replace('_', ' ')}</option>)}</select></label>}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="row"><button className="btn" disabled={existing.length >= 20}>Add step</button>{existing.length >= 20 && <span className="muted small">A checklist has at most 20 steps.</span>}</div>
    </form>
  );
}
