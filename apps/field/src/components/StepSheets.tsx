import { useEffect, useRef, useState } from 'react';
import type { ChecklistItem, MEASURE_UNITS } from '@lugsy/contracts';
import { Sheet } from './ui';

// The labels for every unit in the contracts' MEASURE_UNITS.
const UNIT: Record<(typeof MEASURE_UNITS)[number], string> = { ft_lb: 'ft-lb', nm: 'N·m', psi: 'psi', kpa: 'kPa', mm: 'mm', in32: '/32"' };
export const unitLabel = (u: string | null) => (u ? (UNIT[u as keyof typeof UNIT] ?? u.replace('_', ' ')) : '');

/** Enter a measured value. Checks the allowed range before it is saved. */
export function MeasureSheet({ item, onSave, onClose }: { item: ChecklistItem; onSave: (value: number) => Promise<{ ok: true } | { ok: false; message: string }>; onClose: () => void }) {
  const [text, setText] = useState(item.value !== null ? String(item.value) : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const value = Number(text.replace(',', '.'));
    if (text.trim() === '' || !Number.isFinite(value)) return setError('Enter a number.');
    setBusy(true);
    const r = await onSave(value);
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.message);
  }

  return (
    <Sheet title={item.label} onClose={onClose}>
      <form onSubmit={save}>
        <p className="muted small">Allowed: {item.min}–{item.max} {unitLabel(item.unit)}</p>
        <label className="field">
          <span className="sr">Value in {unitLabel(item.unit)}</span>
          <input ref={input} className="input big" inputMode="decimal" enterKeyHint="done" value={text} onChange={(e) => { setText(e.target.value); setError(null); }} aria-invalid={!!error} aria-describedby={error ? 'measure-error' : undefined} />
        </label>
        <div className="muted" style={{ textAlign: 'center', marginTop: 6 }}>{unitLabel(item.unit)}</div>
        {error && <div className="error" id="measure-error" role="alert">{error}</div>}
        <div className="actions">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>Save</button>
        </div>
      </form>
    </Sheet>
  );
}

/** The customer signs on the screen with a finger. Saved as a PNG like any photo. */
export function SignatureSheet({ customer, onSave, onClose }: { customer: string | null; onSave: (png: Blob) => Promise<void>; onClose: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const [busy, setBusy] = useState(false);
  const last = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const c = canvas.current!;
    const ratio = window.devicePixelRatio || 1;
    c.width = c.clientWidth * ratio;
    c.height = c.clientHeight * ratio;
    const ctx = c.getContext('2d')!;
    ctx.scale(ratio, ratio);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.clientWidth, c.clientHeight);
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#112842';
  }, []);

  const point = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: React.PointerEvent) => {
    canvas.current!.setPointerCapture(e.pointerId);
    last.current = point(e);
  };
  const move = (e: React.PointerEvent) => {
    if (!last.current) return;
    const p = point(e);
    const ctx = canvas.current!.getContext('2d')!;
    ctx.beginPath();
    ctx.moveTo(last.current.x, last.current.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last.current = p;
    setDrawn(true);
  };
  const up = () => {
    last.current = null;
  };
  const clear = () => {
    const c = canvas.current!;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    setDrawn(false);
  };
  async function save() {
    setBusy(true);
    const blob = await new Promise<Blob | null>((resolve) => canvas.current!.toBlob(resolve, 'image/png'));
    if (blob) await onSave(blob);
    setBusy(false);
    onClose();
  }

  return (
    <Sheet title="Customer signature" onClose={onClose}>
      <p className="muted small">{customer ? `Hand the phone to ${customer}.` : 'Hand the phone to the customer.'} By signing, they confirm the work was done.</p>
      <canvas ref={canvas} className="sig" style={{ marginTop: 12 }} aria-label="Signature pad" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
      <div className="actions">
        <button className="btn ghost" onClick={clear} disabled={!drawn}>Clear</button>
        <button className="btn primary" onClick={() => void save()} disabled={!drawn || busy}>Save signature</button>
      </div>
    </Sheet>
  );
}
