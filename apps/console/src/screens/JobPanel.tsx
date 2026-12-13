import { useState } from 'react';
import type { Job, JobException, JobStatus, Payment } from '@lugsy/contracts';
import { EXCEPTION, Loading, money, Panel, phoneText, roleName, StatusBadge, statusLabel, toast, useConsole, useLoad, useSave, windowText } from '../components/ui';

const NEEDS_REASON: readonly string[] = ['on_hold', 'cancelled', 'failed'];
/** What the button says for each move. */
const VERB: Record<string, string> = {
  en_route: 'Mark on the way', on_site: 'Mark on site', installed: 'Mark installed', closed: 'Close job', on_hold: 'Put on hold',
  cancelled: 'Cancel job', failed: 'Mark could not finish', booked: 'Back to booked', rescheduled: 'Mark for rescheduling',
};
const verb = (to: string) => VERB[to] ?? statusLabel(to);
const REASONS: Array<[string, string]> = [
  ['customer_request', 'Customer asked'], ['customer_absent', 'Customer not there'], ['wrong_tire', 'Wrong tire'], ['no_fit', 'Does not fit'],
  ['lock_key_missing', 'Lock key missing'], ['wheel_damage', 'Wheel damage'], ['weather', 'Weather'], ['unsafe_site', 'Unsafe site'],
  ['van_breakdown', 'Van broke down'], ['scheduling', 'Scheduling'], ['other', 'Other'],
];
const MESSAGE_KIND: Record<string, string> = {
  booking_confirmed: 'Booking confirmed', booking_moved: 'New time', on_the_way: 'On the way', job_done: 'Done', booking_cancelled: 'Cancelled', staff_invitation: 'Invitation',
};
const SKIP: Record<string, string> = {
  no_address: 'no address on file', no_consent: 'no consent to texts', customer_erased: 'customer erased', not_configured: 'channel off', outdated: 'no longer true when sent', not_applicable: 'not used for this message',
};

/** One job: who and where, the work, and what the office can do with it now. */
export function JobPanel({ jobId, onClose, onChanged }: { jobId: string; onClose: () => void; onChanged?: (updated?: Job) => void }) {
  const { client, org, can } = useConsole();
  const tz = org.timeZone;
  const job = useLoad(() => client.call('getJob', { params: { jobId } }), [jobId]);
  const site = useLoad(() => client.call('getJobSite', { params: { jobId } }).catch(() => null), [jobId]);
  const messages = useLoad(() => (can('customers.read') ? client.call('listJobMessages', { params: { jobId } }).then((r) => r.items) : Promise.resolve([])), [jobId]);
  const exceptions = useLoad(() => (can('jobs.read') ? client.call('listExceptions', { query: { status: 'open', jobId } }).then((r) => r.items) : Promise.resolve([])), [jobId]);
  const [mode, setMode] = useState<null | 'assign' | 'reschedule' | { to: JobStatus }>(null);

  // The API answers a change with the updated job: show it at once, then refresh the rest behind it.
  const changed = (updated?: Job) => {
    setMode(null);
    if (updated) job.set(() => updated);
    job.reload();
    messages.reload();
    exceptions.reload();
    onChanged?.(updated);
  };

  return (
    <Panel title="Job" onClose={onClose}>
      <Loading state={job}>
        {() => {
          const j = job.data!;
          const s = site.data;
          return (
            <>
              <div className="card">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <StatusBadge status={j.status} />
                  <span className="muted">{windowText(j.window, tz)}</span>
                </div>
                {s ? (
                  <dl className="facts" style={{ marginTop: 12 }}>
                    <dt>Customer</dt><dd>{s.customer.erased ? <span className="muted">Erased on request</span> : <>{s.customer.name}{s.customer.phone ? <span className="muted"> · <a className="plain" href={`tel:${s.customer.phone}`}>{phoneText(s.customer.phone)}</a></span> : null}</>}</dd>
                    {s.vehicle && <><dt>Vehicle</dt><dd>{[s.vehicle.year, s.vehicle.make, s.vehicle.model, s.vehicle.trim].filter(Boolean).join(' ')}{s.vehicle.plate ? <span className="muted"> · {s.vehicle.plate}</span> : null}</dd></>}
                    {s.location && <><dt>Where</dt><dd>{s.location.address.line1}, {s.location.address.city}{s.location.siteNotes ? <div className="muted small">{s.location.siteNotes}</div> : null}</dd></>}
                  </dl>
                ) : site.loading ? null : <p className="muted small">Customer details are not available for this job.</p>}
              </div>

              <div className="card">
                <h3>Work</h3>
                <table style={{ marginTop: 8 }}>
                  <tbody>
                    {j.lines.map((l, i) => (
                      <tr key={i}><td>{l.quantity > 1 ? `${l.quantity} × ` : ''}{l.description}</td><td style={{ textAlign: 'right' }}>{money(l.totalCents, j.currency)}</td></tr>
                    ))}
                    <tr><th>Total</th><th style={{ textAlign: 'right' }}>{money(j.totalCents, j.currency)}</th></tr>
                  </tbody>
                </table>
              </div>

              {(() => {
                const canAssign = can('jobs.assign') && ['booked', 'tires_ordered', 'tires_received', 'assigned'].includes(j.status);
                const canReschedule = can('jobs.manage') && ['booked', 'tires_ordered', 'tires_received', 'assigned', 'on_hold', 'rescheduled'].includes(j.status);
                // "Paid" is never a button: it comes from a captured payment (the Payment card below).
                const moves = j.nextStatuses.filter((s2) => !['assigned', 'paid'].includes(s2));
                if (!canAssign && !canReschedule && moves.length === 0) return null;
                return (
                  <div className="card">
                    <h3>Actions</h3>
                    <div className="row" style={{ marginTop: 10 }}>
                      {canAssign && <button className="btn primary" onClick={() => setMode('assign')}>{j.assignedUserId ? 'Reassign' : 'Assign'}</button>}
                      {canReschedule && <button className="btn" onClick={() => setMode('reschedule')}>Reschedule</button>}
                      {moves.map((to) => (
                        <button key={to} className={`btn ${NEEDS_REASON.includes(to) ? 'danger' : ''}`} onClick={() => setMode({ to })}>{verb(to)}</button>
                      ))}
                    </div>
                    {mode === 'assign' && <Assign job={j} onDone={changed} />}
                    {mode === 'reschedule' && <Reschedule job={j} onDone={changed} />}
                    {mode && typeof mode === 'object' && <Move job={j} to={mode.to} onDone={changed} onCancel={() => setMode(null)} />}
                  </div>
                );
              })()}

              {['installed', 'paid', 'closed'].includes(j.status) && <Payments job={j} onChanged={changed} />}

              {exceptions.data && exceptions.data.length > 0 && (
                <div className="card alert">
                  <h3>Problems</h3>
                  {exceptions.data.map((x) => <ExceptionRow key={x.id} exception={x} onDone={changed} />)}
                </div>
              )}

              {can('customers.read') && (
                <div className="card">
                  <h3>Messages to the customer</h3>
                  {messages.data && messages.data.length === 0 && <p className="muted small">Nothing sent yet.</p>}
                  {messages.data && messages.data.length > 0 && (
                    <table style={{ marginTop: 8 }}>
                      <tbody>
                        {messages.data.map((m) => (
                          <tr key={m.id}>
                            <td>{MESSAGE_KIND[m.kind] ?? m.kind}</td>
                            <td>{m.channel === 'sms' ? 'Text' : 'Email'}</td>
                            <td>{m.status === 'sent' ? <span className="badge ok">Sent</span> : m.status === 'failed' ? <span className="badge bad" title={m.errorCode ?? ''}>Refused</span> : <span className="muted small">Not sent: {SKIP[m.skipReason ?? ''] ?? m.skipReason}</span>}</td>
                            <td className="muted small">{new Date(m.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </>
          );
        }}
      </Loading>
    </Panel>
  );
}

/** An open problem on the job: what happened, when, and closing it once dealt with. */
function ExceptionRow({ exception, onDone }: { exception: JobException; onDone: () => void }) {
  const { can } = useConsole();
  const save = useSave('resolveException');
  const [gone, setGone] = useState(false);
  // Closing an exception almost never fails, so the row goes at once and comes back only if the API refuses.
  const close = async (outcome: 'resolved' | 'dismissed') => {
    setGone(true);
    if (await save.run({ params: { exceptionId: exception.id }, body: { version: exception.version, outcome } })) {
      toast(outcome === 'resolved' ? 'Marked as dealt with.' : 'Dismissed.');
      onDone();
    } else setGone(false);
  };
  if (gone) return null;
  return (
    <div className="row" style={{ justifyContent: 'space-between', padding: '8px 0', flexWrap: 'wrap', gap: 8 }}>
      <span>
        <b>{EXCEPTION[exception.code] ?? exception.code}</b>
        <span className="muted small"> · {new Date(exception.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
        {exception.code === 'tires_late' && <div className="muted small">Closes by itself when the tires are received or the job is moved.</div>}
      </span>
      {can('jobs.manage') && (
        <span className="row">
          <button className="btn small" disabled={save.busy} onClick={() => void close('resolved')}>Dealt with</button>
          <button className="btn link small" disabled={save.busy} onClick={() => void close('dismissed')}>Dismiss</button>
        </span>
      )}
      {save.error && <p className="error" style={{ width: '100%' }}>{save.error}</p>}
    </div>
  );
}

function Assign({ job, onDone }: { job: Job; onDone: (updated: Job) => void }) {
  const { client } = useConsole();
  const candidates = useLoad(() => client.call('getJobCandidates', { params: { jobId: job.id } }).then((r) => r.items), [job.id]);
  const save = useSave('assignJob');
  const why: Record<string, string> = { no_shift: 'no shift covering the window', busy: 'busy with another job', van_cannot_handle: 'van cannot take these wheels' };
  return (
    <div className="form" style={{ marginTop: 12 }}>
      <Loading state={candidates}>
        {() => (
          <table>
            <tbody>
              {candidates.data!.map((c) => (
                <tr key={c.userId}>
                  <td>{c.name}{c.current ? <span className="muted"> · assigned now</span> : null}</td>
                  <td className="muted small">{c.available ? 'Free' : why[c.reason ?? ''] ?? c.reason}</td>
                  <td style={{ textAlign: 'right' }}>
                    <button className="btn" disabled={!c.available || c.current || save.busy} onClick={async () => {
                      const updated = await save.run({ params: { jobId: job.id }, body: { version: job.version, userId: c.userId } });
                      if (updated) {
                        toast(`Assigned to ${c.name}.`);
                        onDone(updated);
                      }
                    }}>Assign</button>
                  </td>
                </tr>
              ))}
              {candidates.data!.length === 0 && <tr><td className="muted">Nobody on the team does field work yet.</td></tr>}
            </tbody>
          </table>
        )}
      </Loading>
      {save.error && <p className="error">{save.error}</p>}
    </div>
  );
}

function Reschedule({ job, onDone }: { job: Job; onDone: (updated: Job) => void }) {
  const { org } = useConsole();
  const local = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: org.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)).replace(', ', 'T');
  const [start, setStart] = useState(local(job.window.start));
  const [hours, setHours] = useState(String(Math.round((Date.parse(job.window.end) - Date.parse(job.window.start)) / 3_600_000) || 2));
  const save = useSave('rescheduleJob');
  return (
    <form className="form" style={{ marginTop: 12 }} onSubmit={async (e) => {
      e.preventDefault();
      const startIso = zonedToUtc(start, org.timeZone);
      const endIso = new Date(Date.parse(startIso) + Number(hours) * 3_600_000).toISOString();
      const updated = await save.run({ params: { jobId: job.id }, body: { version: job.version, window: { start: startIso, end: endIso } } });
      if (updated) {
        toast('Rescheduled. The customer is told the new time.');
        onDone(updated);
      }
    }}>
      <div className="two">
        <label className="field">New start <small>{org.timeZone}</small><input className="input" type="datetime-local" required value={start} onChange={(e) => setStart(e.target.value)} /></label>
        <label className="field">Window length<select className="input" value={hours} onChange={(e) => setHours(e.target.value)}>{[1, 2, 3, 4].map((h) => <option key={h} value={h}>{h} hour{h > 1 ? 's' : ''}</option>)}</select></label>
      </div>
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy}>Save new time</button></div>
    </form>
  );
}

function Move({ job, to, onDone, onCancel }: { job: Job; to: JobStatus; onDone: (updated: Job) => void; onCancel: () => void }) {
  const needsReason = NEEDS_REASON.includes(to);
  const [reason, setReason] = useState(needsReason ? '' : 'none');
  const save = useSave('transitionJob');
  return (
    <form className="form" style={{ marginTop: 12 }} onSubmit={async (e) => {
      e.preventDefault();
      const body = needsReason ? { to, version: job.version, reason: reason as never } : { to, version: job.version };
      const updated = await save.run({ params: { jobId: job.id }, body });
      if (updated) {
        toast(`Marked ${statusLabel(to).toLowerCase()}.`);
        onDone(updated);
      }
    }}>
      <p><b>{verb(to)}</b>?{to === 'cancelled' ? ' The customer is told.' : ''}</p>
      {needsReason && (
        <label className="field">Why<select className="input" required value={reason} onChange={(e) => setReason(e.target.value)}><option value="" disabled>Choose a reason</option>{REASONS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      )}
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className={`btn ${needsReason ? 'dark' : 'primary'}`} disabled={save.busy || !reason}>Confirm</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

/** A wall-clock time in a time zone ("2026-12-14T09:00") as a UTC instant, without a date library. */
export function zonedToUtc(local: string, timeZone: string): string {
  const asUtc = Date.parse(`${local}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(asUtc));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return new Date(asUtc - (shown - asUtc)).toISOString();
}

export { roleName };

const REFUND_REASONS: Array<[string, string]> = [['customer_request', 'Customer asked'], ['service_issue', 'Problem with the work'], ['wrong_tire', 'Wrong tire'], ['duplicate', 'Charged twice'], ['other', 'Other']];
const REFUND_STATUS: Record<string, [string, string]> = { requested: ['Sending', 'warn'], pending: ['With the bank', 'warn'], succeeded: ['Refunded', 'ok'], failed: ['Refused', 'bad'] };
const DECLINE: Record<string, string> = { card_declined: 'declined', insufficient_funds: 'insufficient funds', expired_card: 'expired card', payment_method_unknown: 'card no longer on file', amount_mismatch: 'amount did not match', job_total_changed: 'job total changed' };
const ACCOUNT: Record<string, string> = {
  'asset.provider_clearing': 'Held by the payment provider', 'revenue.tires': 'Tire sales', 'revenue.service': 'Service', 'revenue.fees': 'Fees',
  'revenue.discounts': 'Discounts', 'liability.sales_tax': 'Sales tax owed', 'revenue.refunds': 'Refunds',
};

function paymentBadge(p: Payment): [string, string] {
  if (p.status === 'pending') {
    if (p.failureCode) return [`Declined: ${DECLINE[p.failureCode] ?? p.failureCode}`, 'bad'];
    return [p.savedCard ? 'Charging saved card' : 'Waiting for the card', 'warn'];
  }
  return ({ captured: ['Paid', 'ok'], partially_refunded: ['Partly refunded', 'ok'], refunded: ['Refunded', ''], failed: ['Failed', 'bad'], voided: ['Voided', ''], authorized: ['Authorized', 'warn'] } as Record<string, [string, string]>)[p.status] ?? [p.status, ''];
}

/**
 * The job's money (ADR 0031): payments and their refunds, starting a charge when none has, refunding,
 * and the ledger lines behind it all. The card itself is only ever typed into the provider's form, by
 * the customer on the booking site or on the technician's phone.
 */
function Payments({ job, onChanged }: { job: Job; onChanged: () => void }) {
  const { client, can } = useConsole();
  const payments = useLoad(() => client.call('listJobPayments', { params: { jobId: job.id } }).then((r) => r.items), [job.id, job.status, job.version]);
  const [showLedger, setShowLedger] = useState(false);
  const ledger = useLoad(() => (showLedger && can('money.read') ? client.call('getJobLedger', { params: { jobId: job.id } }) : Promise.resolve(null)), [job.id, showLedger, payments.data]);
  const [refunding, setRefunding] = useState<string | null>(null);
  const charge = useSave('createJobPayment');
  const test = useSave('completeTestPayment');
  const list = payments.data ?? [];
  const live = list.find((p) => ['pending', 'authorized', 'captured', 'partially_refunded'].includes(p.status));
  const refresh = () => {
    payments.reload();
    onChanged();
  };

  async function chargeNow() {
    const r = await charge.run({ params: { jobId: job.id } });
    if (!r) return;
    toast(r.payment.savedCard ? (r.payment.failureCode ? 'The saved card was declined. The technician can take another card.' : 'Charging the card saved at booking.') : 'Payment opened. The technician takes the card on their phone.');
    refresh();
  }

  async function testCard(outcome: 'succeeded' | 'declined') {
    if (await test.run({ params: { jobId: job.id }, body: { outcome } })) {
      toast(outcome === 'succeeded' ? 'Paid with the test card.' : 'Test card declined.');
      refresh();
    }
  }

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3>Payment</h3>
        {can('money.read') && list.length > 0 && <button className="btn small" onClick={() => setShowLedger((v) => !v)}>{showLedger ? 'Hide ledger' : 'Ledger'}</button>}
      </div>
      <Loading state={payments}>
        {() => (
          <>
            {list.length === 0 && (
              <p className="muted small" style={{ marginTop: 6 }}>
                {job.status === 'installed' ? 'Not paid yet. A card saved at booking is charged automatically; otherwise the technician takes the card on their phone.' : 'No card payment recorded for this job.'}
              </p>
            )}
            {list.map((p) => {
              const [label, tone] = paymentBadge(p);
              const owed = p.amountCents - p.refundedCents - p.refunds.filter((f) => f.status === 'requested' || f.status === 'pending').reduce((n, f) => n + f.amountCents, 0);
              return (
                <div key={p.id} className="pay-row">
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <span>
                      <b>{money(p.amountCents, p.currency)}</b> <span className={`badge ${tone}`}>{label}</span>
                      <span className="muted small"> · {p.savedCard ? 'card saved at booking' : 'card on site'} · {new Date(p.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
                    </span>
                    <span className="row" style={{ gap: 6 }}>
                      {p.status === 'pending' && p.provider === 'test' && can('money.capture') && (
                        <>
                          <button className="btn small" disabled={test.busy} onClick={() => void testCard('succeeded')}>Pay with test card</button>
                          <button className="btn small" disabled={test.busy} onClick={() => void testCard('declined')}>Decline</button>
                        </>
                      )}
                      {(p.status === 'captured' || p.status === 'partially_refunded') && owed > 0 && can('money.refund') && refunding !== p.id && <button className="btn small" onClick={() => setRefunding(p.id)}>Refund</button>}
                    </span>
                  </div>
                  {p.refunds.length > 0 && (
                    <table style={{ marginTop: 6 }}>
                      <tbody>
                        {p.refunds.map((f) => {
                          const [st, t] = REFUND_STATUS[f.status] ?? [f.status, ''];
                          return (
                            <tr key={f.id}>
                              <td>Refund {money(f.amountCents, p.currency)}</td>
                              <td className="muted small">{REFUND_REASONS.find(([k]) => k === f.reason)?.[1] ?? f.reason}</td>
                              <td><span className={`badge ${t}`} title={f.failureCode ?? ''}>{st}</span></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                  {refunding === p.id && <RefundForm payment={p} maxCents={owed} onDone={() => { setRefunding(null); refresh(); }} onCancel={() => setRefunding(null)} />}
                </div>
              );
            })}
            {test.error && <p className="bad-text small">{test.error}</p>}
            {job.status === 'installed' && !live && can('money.capture') && (
              <div style={{ marginTop: 10 }}>
                <button className="btn primary" disabled={charge.busy} onClick={() => void chargeNow()}>{charge.busy ? 'Starting…' : 'Charge now'}</button>
                <span className="muted small" style={{ marginLeft: 10 }}>Charges the card saved at booking, if there is one.</span>
                {charge.error && <p className="bad-text small">{charge.error}</p>}
              </div>
            )}
            {showLedger && (
              <Loading state={ledger}>
                {() =>
                  ledger.data && (
                    <table style={{ marginTop: 10 }}>
                      <thead><tr><th>Account</th><th style={{ textAlign: 'right' }}>Debit</th><th style={{ textAlign: 'right' }}>Credit</th></tr></thead>
                      <tbody>
                        {ledger.data.entries.map((e, i) => (
                          <tr key={i}>
                            <td>{ACCOUNT[e.account] ?? e.account}{e.memo ? <div className="muted small">{e.memo}</div> : null}</td>
                            <td style={{ textAlign: 'right' }}>{e.debitCents ? money(e.debitCents, e.currency) : ''}</td>
                            <td style={{ textAlign: 'right' }}>{e.creditCents ? money(e.creditCents, e.currency) : ''}</td>
                          </tr>
                        ))}
                        <tr><th>Totals</th><th style={{ textAlign: 'right' }}>{money(ledger.data.totals.debitCents, job.currency)}</th><th style={{ textAlign: 'right' }}>{money(ledger.data.totals.creditCents, job.currency)}</th></tr>
                      </tbody>
                    </table>
                  )
                }
              </Loading>
            )}
          </>
        )}
      </Loading>
    </div>
  );
}

/** Refunding part or all of what is left on a payment, with a reason the books keep. */
function RefundForm({ payment, maxCents, onDone, onCancel }: { payment: Payment; maxCents: number; onDone: () => void; onCancel: () => void }) {
  const [amount, setAmount] = useState((maxCents / 100).toFixed(2));
  const [reason, setReason] = useState('customer_request');
  const save = useSave('requestRefund');
  const cents = Math.round(Number(amount.replace(/[$,\s]/g, '')) * 100);
  const valid = Number.isFinite(cents) && cents > 0 && cents <= maxCents;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid) return;
    if (await save.run({ params: { paymentId: payment.id }, body: { amountCents: cents, reason: reason as Payment['refunds'][number]['reason'] } })) {
      toast(`Refund of ${money(cents, payment.currency)} sent to the payment provider.`);
      onDone();
    }
  }

  return (
    <form className="form" style={{ marginTop: 10 }} onSubmit={(e) => void submit(e)}>
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <label className="field">Amount<input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={!valid} /></label>
        <label className="field">Reason
          <select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>{REFUND_REASONS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        </label>
      </div>
      <p className="muted small">Up to {money(maxCents, payment.currency)}. The money goes back to the card it came from; this cannot be undone.</p>
      {save.error && <p className="bad-text small">{save.error}</p>}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn danger" disabled={!valid || save.busy}>{save.busy ? 'Refunding…' : `Refund ${valid ? money(cents, payment.currency) : ''}`}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
