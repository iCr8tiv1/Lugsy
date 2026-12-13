import { useEffect, useState } from 'react';
import type { Board, Suggestion } from '@lugsy/contracts';
import { LugsyApiError } from '@lugsy/sdk';
import { problemText, toast, useConsole } from '../components/ui';

/*
 * Intelligence v0 on the Today board (ADR 0029): suggestions from simple rules, each one accepted or
 * dismissed by a person. Nothing changes on its own: "Handle it" records the decision and opens the
 * job; "Mark ordered" records that the tires were ordered. Shown with the intel_suggestions flag and
 * the intel.read permission, and only for today (the rules look at now).
 */

const REJECT_REASONS = ['Customer is fine with a later time', 'Not actually late', 'We keep enough in stock', 'Already handled'];
const time = (iso: string, timeZone: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone });

export function Suggestions({ board, active, onOpen, onLoaded }: { board: Board; active: boolean; onOpen: (jobId: string) => void; onLoaded: (jobIds: ReadonlySet<string>, count: number) => void }) {
  const { client, org, can } = useConsole();
  const enabled = active && org.flags.includes('intel_suggestions') && can('intel.read');
  const [items, setItems] = useState<Suggestion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setItems(null);
      onLoaded(new Set(), 0);
      return;
    }
    let live = true;
    const load = async () => {
      try {
        const r = await client.call('listSuggestions', { query: { status: 'proposed', limit: 50 } });
        if (!live) return;
        setItems(r.items);
        setError(null);
        onLoaded(new Set(r.items.flatMap((s) => (s.detail.kind === 'late_risk' ? [s.detail.jobId] : []))), r.items.length);
      } catch (e) {
        if (live) setError(problemText(e));
      }
    };
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
    // onLoaded is the board's state setter (stable); tick reloads after a check or a decision.
  }, [client, enabled, tick, onLoaded]);

  if (!enabled) return null;

  const decide = async (s: Suggestion, decision: 'accept' | 'reject', reason?: string) => {
    setBusy(s.id);
    // The card leaves at once; if the API refuses, the refresh in finally brings back the true list.
    setItems((cur) => cur?.filter((x) => x.id !== s.id) ?? null);
    setRejecting(null);
    try {
      await client.call('decideSuggestion', { params: { suggestionId: s.id }, body: { decision, version: s.version, ...(reason ? { reason } : {}) }, idempotencyKey: `decide-${s.id}-${s.version}` });
      if (decision === 'accept' && s.detail.kind === 'late_risk') onOpen(s.detail.jobId);
      else toast(decision === 'accept' ? 'Marked as ordered.' : `Dismissed. It won’t come back ${s.detail.kind === 'late_risk' ? 'for this job today' : 'for a week'}.`);
    } catch (e) {
      toast(e instanceof LugsyApiError && e.status === 409 ? 'That suggestion changed or was already decided. Showing the latest.' : problemText(e));
    } finally {
      setBusy(null);
      setTick((n) => n + 1);
    }
  };

  const checkNow = async () => {
    setBusy('refresh');
    try {
      const r = await client.call('refreshSuggestions', {});
      toast(r.created + r.updated + r.expired === 0 ? 'Checked: nothing new.' : `Checked: ${r.created} new, ${r.updated} updated, ${r.expired} no longer apply.`);
    } catch (e) {
      toast(problemText(e));
    } finally {
      setBusy(null);
      setTick((n) => n + 1);
    }
  };

  const stops = new Map(board.routes.flatMap((r) => r.stops.map((s) => [s.jobId, { stop: s, route: r }] as const)));

  return (
    <div className="suggestions">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="muted small">Suggestions{items ? ` · ${items.length}` : ''}</span>
        <button className="btn link small" disabled={busy === 'refresh'} onClick={checkNow}>{busy === 'refresh' ? 'Checking…' : 'Check now'}</button>
      </div>
      {error && <div className="banner bad">{error}</div>}
      {items?.map((s) => {
        const d = s.detail;
        const where = d.kind === 'late_risk' ? stops.get(d.jobId) : undefined;
        return (
          <article key={s.id} className={`card suggestion ${d.kind}`}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className={`kicker ${d.kind === 'late_risk' ? 'warn' : ''}`}>{d.kind === 'late_risk' ? 'Likely late' : 'Reorder'}</span>
              <span className="muted small">{d.kind === 'late_risk' ? (where?.route.technician.name ?? '') : `${d.daysOfCover} days left`}</span>
            </div>
            {d.kind === 'late_risk' ? (
              <>
                <h3 style={{ marginTop: 4 }}>{where ? `Stop ${where.stop.sequence}, ${where.stop.city}` : 'A job'}: about {d.minutesLate} min past the window</h3>
                <p className="muted small" style={{ margin: '4px 0 8px' }}>
                  Arrives around {time(d.projectedArrival, board.timeZone)}, window ends {time(d.windowEnd, board.timeZone)}. {d.basis === 'live' ? 'From the van’s position.' : 'The day is running behind.'}
                </p>
              </>
            ) : (
              <>
                <h3 style={{ marginTop: 4 }}>Order {d.quantity} × {d.description}</h3>
                <p className="muted small" style={{ margin: '4px 0 8px' }}>
                  {d.freeOnHand} in stock{d.onOrder ? `, ${d.onOrder} on order` : ''}. About {d.perWeek} fitted a week from stock.
                </p>
              </>
            )}
            {rejecting === s.id ? (
              <div className="reasons" role="group" aria-label="Why dismiss it?">
                {REJECT_REASONS.filter((r) => (d.kind === 'late_risk' ? !r.includes('stock') : !r.includes('late'))).map((r) => (
                  <button key={r} className="btn small" disabled={busy === s.id} onClick={() => void decide(s, 'reject', r)}>{r}</button>
                ))}
                <button className="btn link small" onClick={() => setRejecting(null)}>Keep it</button>
              </div>
            ) : (
              <div className="row">
                <button className="btn primary" disabled={busy === s.id} onClick={() => void decide(s, 'accept')}>{d.kind === 'late_risk' ? 'Handle it' : 'Mark ordered'}</button>
                <button className="btn" disabled={busy === s.id} onClick={() => setRejecting(s.id)}>Dismiss</button>
              </div>
            )}
          </article>
        );
      })}
      {items && items.length > 0 && <p className="muted small" style={{ margin: '2px 2px 8px' }}>From simple rules. Nothing changes until you act.</p>}
    </div>
  );
}
