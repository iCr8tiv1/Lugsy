import { useEffect, useRef, useState } from 'react';
import type { ChecklistItem } from '@lugsy/contracts';
import type { ChecklistView } from '@lugsy/field-client';
import { Back, Camera, Car, Check, Gauge, Nav, Pen, Phone, Pin, Tire } from '../components/icons';
import { PaymentCard } from '../components/PaymentCard';
import { MeasureSheet, SignatureSheet, unitLabel } from '../components/StepSheets';
import { SyncBar } from '../components/SyncBar';
import { isFinished, mapsLink, timeWindow, toast, useField, vehicleName } from '../components/ui';
import { preparePhoto } from '../lib/image';

const PHASES = [
  { key: 'en_route', label: 'On the way' },
  { key: 'on_site', label: 'On site' },
  { key: 'installed', label: 'Installed' },
] as const;
const ORDER = ['assigned', 'en_route', 'on_site', 'installed', 'paid', 'closed'];

export function Job({ jobId, back, openJob }: { jobId: string; back: () => void; openJob: (jobId: string) => void }) {
  const [state, session] = useField();
  const [measuring, setMeasuring] = useState<ChecklistItem | null>(null);
  const [signing, setSigning] = useState<ChecklistItem | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const photoFor = useRef<ChecklistItem | null>(null);

  useEffect(() => {
    void session.loadPhotos(jobId);
  }, [session, jobId, state.lastSyncedAt]);

  const day = session.day();
  const stop = day?.stops.find((s) => s.jobId === jobId);
  const other = day?.otherJobs.find((j) => j.jobId === jobId);
  const site = state.sites[jobId];
  const list = session.checklist(jobId);
  const status = session.jobStatus(jobId);
  const rank = ORDER.indexOf(status);
  const onSite = status === 'on_site';
  const finished = isFinished(status);
  const tz = day?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const slot = stop?.window ?? other?.window;

  if (!day || (!stop && !other)) {
    return (
      <div className="app">
        <header className="job-head"><button className="icon-btn light" onClick={back} aria-label="Back to route"><Back /></button></header>
        <div className="empty"><p>This job is not on today's route anymore.</p><button className="btn ghost small" onClick={back}>Back to route</button></div>
      </div>
    );
  }

  const required = list?.items.filter((i) => i.required) ?? [];
  const requiredDone = required.filter((i) => i.done).length;
  const nextStop = day.stops.find((s) => s.jobId !== jobId && !isFinished(s.status));
  const maps = mapsLink(site, stop?.point ?? null);

  async function advance() {
    const r = await session.advance(jobId);
    if (!r.ok) return toast(r.message);
    const now = session.jobStatus(jobId);
    toast(now === 'en_route' ? 'On your way.' : now === 'on_site' ? 'Arrived. The checklist is open.' : 'Job complete. Nice work.');
    if (now === 'installed') scrollTo({ top: 0, behavior: 'smooth' });
  }

  function tapItem(item: ChecklistItem) {
    if (!onSite) return toast('The checklist opens when you arrive.');
    if (item.kind === 'confirm') {
      if (item.done) return;
      void session.confirmStep(jobId, item);
    } else if (item.kind === 'measure') setMeasuring(item);
    else if (item.kind === 'signature') setSigning(item);
    else {
      photoFor.current = item;
      photoInput.current?.click();
    }
  }

  async function onPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const item = photoFor.current;
    e.target.value = '';
    if (!file || !item) return;
    const { blob, contentType } = await preparePhoto(file);
    const r = await session.photoStep(jobId, item, blob, contentType);
    toast(r.ok ? 'Photo saved.' : r.message);
  }

  const action = (() => {
    if (status === 'assigned') return { label: 'On my way', run: advance, disabled: false };
    if (status === 'en_route') return { label: "I've arrived", run: advance, disabled: false };
    if (onSite) {
      const left = required.length - requiredDone;
      return { label: left > 0 ? `Complete job · ${left} step${left === 1 ? '' : 's'} left` : 'Complete job', run: advance, disabled: left > 0 };
    }
    return null;
  })();

  return (
    <div className="app">
      <header className="job-head">
        <div className="head-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <button className="icon-btn light" onClick={back} aria-label="Back to route"><Back /></button>
          <span className="muted small">{stop ? `Stop ${stop.sequence} of ${day.stops.length}` : 'Added job'}{slot ? ` · ${timeWindow(slot, tz)}` : ''}</span>
        </div>
        <h1 className="h">{vehicleName(site, stop ? `Stop in ${stop.city}` : 'Job')}</h1>
        <div className="muted">{site?.location ? `${site.location.address.line1}, ${site.location.address.city}` : stop?.city}</div>
        <div className="steps" aria-label="Job progress">
          {PHASES.map((p) => {
            const r = ORDER.indexOf(p.key);
            return <span key={p.key} className={r < rank ? 'past' : r === rank ? 'now' : ''} aria-current={r === rank ? 'step' : undefined}>{r < rank && <Check width={12} height={12} style={{ verticalAlign: '-2px', marginRight: 2 }} />}{p.label}</span>;
          })}
        </div>
      </header>
      <SyncBar />
      <main className="content">
        {['installed', 'paid', 'closed'].includes(status) && <PaymentCard jobId={jobId} status={status} />}
        <div className="card facts">
          {site?.customer && !site.customer.erased && <div className="fact"><Phone /><div style={{ flex: 1 }}><div style={{ fontWeight: 600 }}>{site.customer.name}</div>{site.customer.phone && <div className="small muted">{formatPhone(site.customer.phone)}</div>}</div></div>}
          {site?.vehicle && <div className="fact"><Car /><div>{vehicleName(site, '')}{site.vehicle.trim ? ` ${site.vehicle.trim}` : ''}{site.vehicle.plate ? <span className="muted"> · {site.vehicle.plate}</span> : null}</div></div>}
          {stop?.tires.map((t) => <div className="fact" key={t.description}><Tire /><div><span className="num">{t.quantity} ×</span> {t.description}</div></div>)}
          {site?.location && <div className="fact"><Pin /><div>{site.location.address.line1}{site.location.address.line2 ? `, ${site.location.address.line2}` : ''}<div className="small muted">{site.location.address.city}, {site.location.address.region} {site.location.address.postalCode}</div></div></div>}
          {site?.location?.siteNotes && <div className="note">{site.location.siteNotes}</div>}
          {!site && <div className="small muted">Customer details show here while the job is yours and active.</div>}
          {!finished && (
            <div className="row-actions">
              {site?.customer.phone && <a className="btn ghost small" style={{ flex: 1 }} href={`tel:${site.customer.phone}`}><Phone width={18} height={18} />Call</a>}
              {maps && <a className="btn ghost small" style={{ flex: 1 }} href={maps} target="_blank" rel="noreferrer"><Nav width={18} height={18} />Directions</a>}
            </div>
          )}
        </div>

        {list && list.items.length > 0 && (
          <>
            <div className="section-title" style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Checklist</span><span>{requiredDone} of {required.length} required</span>
            </div>
            <div className={`progress ${list.complete ? 'complete' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={required.length} aria-valuenow={requiredDone} aria-label="Checklist progress">
              <div style={{ width: `${required.length ? (requiredDone / required.length) * 100 : 100}%` }} />
            </div>
            {!onSite && !finished && <p className="small muted" style={{ margin: '4px 4px 0' }}>Opens when you tap "I've arrived".</p>}
            <div className="card list">
              {list.items.map((item) => (
                <ChecklistRow key={item.key} item={item} enabled={onSite} onTap={() => tapItem(item)} />
              ))}
            </div>
          </>
        )}
        {(status === 'cancelled' || status === 'failed') && (
          <div className="card" style={{ textAlign: 'center' }}>
            <div className="h" style={{ fontSize: 18 }}>{status === 'cancelled' ? 'Job cancelled' : 'Job not completed'}</div>
            <div className="small muted">The office has the details.</div>
          </div>
        )}
      </main>
      <input ref={photoInput} type="file" accept="image/*" capture="environment" hidden onChange={(e) => void onPhoto(e)} />
      <div className="dock">
        <div className="dock-inner">
          {action ? (
            <button className={`btn ${onSite && !action.disabled ? 'ok' : 'primary'}`} disabled={action.disabled} onClick={() => void action.run()}>{action.label}</button>
          ) : nextStop ? (
            <button className="btn primary" onClick={() => openJob(nextStop.jobId)}>Next: stop {nextStop.sequence}</button>
          ) : (
            <button className="btn dark" onClick={back}>Back to route</button>
          )}
        </div>
      </div>
      {measuring && <MeasureSheet item={measuring} onSave={(v) => session.measureStep(jobId, measuring, v)} onClose={() => setMeasuring(null)} />}
      {signing && (
        <SignatureSheet
          customer={site?.customer.erased ? null : (site?.customer.name ?? null)}
          onSave={async (png) => {
            const r = await session.photoStep(jobId, signing, png, 'image/png');
            toast(r.ok ? 'Signature saved.' : r.message);
          }}
          onClose={() => setSigning(null)}
        />
      )}
    </div>
  );
}

function ChecklistRow({ item, enabled, onTap }: { item: ChecklistView['items'][number]; enabled: boolean; onTap: () => void }) {
  const [state, session] = useField();
  const [thumb, setThumb] = useState<string | null>(null);
  const isMedia = item.kind === 'photo' || item.kind === 'signature';

  useEffect(() => {
    let live = true;
    if (item.blobId) void session.blobUrl(item.blobId).then((u) => live && setThumb(u));
    else setThumb(item.mediaId ? (state.photoUrls[item.mediaId] ?? null) : null);
    return () => {
      live = false;
    };
  }, [item.blobId, item.mediaId, state.photoUrls, session]);

  const Icon = item.kind === 'measure' ? Gauge : item.kind === 'signature' ? Pen : item.kind === 'photo' ? Camera : null;
  const detail = item.kind === 'measure'
    ? item.done && item.value !== null ? `${item.value} ${unitLabel(item.unit)}` : `${item.min}–${item.max} ${unitLabel(item.unit)}`
    : item.kind === 'photo' ? (item.done ? 'Photo taken' : 'Take a photo')
      : item.kind === 'signature' ? (item.done ? 'Signed' : 'Customer signs on the phone') : null;
  // Done confirm steps cannot be undone; done measures, photos and signatures can be redone.
  const tappable = enabled && !(item.kind === 'confirm' && item.done);

  return (
    <button className={`check ${item.done ? 'done' : ''}`} onClick={onTap} disabled={!tappable} aria-label={`${item.label}${item.done ? ', done' : ''}${item.required ? '' : ', optional'}`}>
      <span className="box">{item.done && <Check width={16} height={16} />}</span>
      <span>
        <span className="label">{item.label}</span>
        <span className="meta">
          {Icon && <Icon width={14} height={14} />}
          {detail && <span>{detail}</span>}
          {!item.required && <span>· Optional</span>}
          {item.pending && <span className="waiting">· Waiting to send</span>}
        </span>
      </span>
      {isMedia && item.done ? (thumb ? <img className="thumb" src={thumb} alt="" /> : <span className="thumb"><Check width={16} height={16} /></span>) : <span />}
    </button>
  );
}

function formatPhone(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}
