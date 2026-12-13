import { useEffect, useState } from 'react';
import { CHECKLIST_PHOTO_KINDS, MEASURE_UNITS, type ChecklistStep, type RuleSet, type RuleSetVersion } from '@lugsy/contracts';
import { Loading, money, toast, useConsole, useLoad, useSave } from '../components/ui';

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
    </div>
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

        <div className="card">
          <div className="head"><h2>Checklist</h2><span className="muted small">What technicians record before a job counts as installed</span></div>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead><tr><th>Step</th><th>Kind</th><th>Required</th><th /></tr></thead>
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
