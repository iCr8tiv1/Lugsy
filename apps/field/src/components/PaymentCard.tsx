import { useCallback, useEffect, useRef, useState } from 'react';
import type { CreatePaymentResponse, Payment } from '@lugsy/contracts';
import { hasCardForm, mountCardForm, type CardForm } from '@lugsy/payments-adapter/browser';
import { LugsyApiError } from '@lugsy/sdk';
import { Check } from './icons';
import { toast, useField } from './ui';

/*
 * Taking payment once a job is installed (ADR 0031). A card the customer saved when booking is charged
 * by the server on its own; this card shows that happening. Otherwise, or when that card is declined,
 * the technician hands the phone over and the customer pays in the payment provider's own form: LUGSY
 * never sees the card. Payment needs signal, so nothing here is queued for later.
 */

export const money = (cents: number, currency = 'USD') => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);

const PROBLEM: Record<string, string> = {
  'payment.no_account': 'Card payments are not set up for this company yet. Tell the office.',
  'payment.account_not_enabled': 'The company’s payment account is not ready to take cards. Tell the office.',
  'payment.job_not_payable': 'Payment opens once the job is marked complete.',
};

const DECLINE: Record<string, string> = {
  card_declined: 'was declined',
  insufficient_funds: 'was declined for insufficient funds',
  expired_card: 'has expired',
  payment_method_unknown: 'is no longer on file',
};

type Phase =
  | { kind: 'loading' }
  | { kind: 'offline' }
  | { kind: 'ready'; payments: Payment[] }
  | { kind: 'collecting'; started: CreatePaymentResponse };

export function PaymentCard({ jobId, status }: { jobId: string; status: string }) {
  const [state, session] = useField();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** This phone sent a card to the provider: the payment now waits on the bank, not on the customer. */
  const [cardSent, setCardSent] = useState(false);
  const synced = session.jobSynced(jobId);
  const paidStatus = status === 'paid' || status === 'closed';

  const load = useCallback(async () => {
    try {
      const payments = await session.payments(jobId);
      setPhase((p) => (p.kind === 'collecting' && !payments.some(isPaid) ? p : { kind: 'ready', payments }));
      if (payments.some(isPaid) && !paidStatus) void session.refresh();
    } catch {
      setPhase((p) => (p.kind === 'loading' ? { kind: 'offline' } : p));
    }
  }, [session, jobId, paidStatus]);

  useEffect(() => {
    if (synced) void load();
  }, [synced, load, state.lastSyncedAt]);

  const payments = phase.kind === 'ready' ? phase.payments : [];
  const paid = payments.find(isPaid);
  const open = payments.find((p) => p.status === 'pending');
  // A saved card being charged, or a card the provider is still checking: look again shortly.
  const charging = Boolean(open && !open.failureCode && (open.savedCard || cardSent));
  const waiting = phase.kind === 'ready' && charging;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [waiting, load]);

  async function start() {
    setBusy(true);
    setProblem(null);
    try {
      const started = await session.startPayment(jobId);
      // The server charged the card saved at booking itself: nothing for the customer to type.
      if (started.payment.savedCard && !started.payment.failureCode) setPhase({ kind: 'ready', payments: [started.payment] });
      else setPhase({ kind: 'collecting', started });
    } catch (e) {
      if (e instanceof LugsyApiError && e.code === 'payment.already_paid') return void load();
      setProblem(e instanceof LugsyApiError ? ((e.code && PROBLEM[e.code]) || e.message) : 'No signal. Payment needs a connection: try again in a moment.');
    } finally {
      setBusy(false);
    }
  }

  async function testCard(outcome: 'succeeded' | 'declined') {
    setBusy(true);
    try {
      const p = await session.finishTestPayment(jobId, outcome);
      if (isPaid(p)) {
        toast('Paid. Thank you!');
        await session.refresh();
      } else toast('Test card declined.');
      setPhase({ kind: 'ready', payments: [p] });
    } catch (e) {
      toast(e instanceof LugsyApiError ? e.message : 'No signal. Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (paidStatus || paid) {
    const p = paid ?? null;
    return (
      <div className="card pay done" aria-live="polite">
        <div className="pay-head"><span className="pay-tick"><Check width={18} height={18} /></span><div><div className="h pay-title">Paid{p ? ` ${money(p.amountCents, p.currency)}` : ''}</div><div className="small muted">{p?.savedCard ? 'Charged to the card saved at booking.' : 'The receipt goes to the customer.'}</div></div></div>
      </div>
    );
  }
  if (status !== 'installed') return null;

  let body: React.ReactNode;
  if (!synced) {
    body = <p className="small muted pay-row"><span className="spinner" />Payment opens once “Job complete” has sent.</p>;
  } else if (phase.kind === 'loading') {
    body = <p className="small muted pay-row"><span className="spinner" />Checking payment…</p>;
  } else if (phase.kind === 'offline') {
    body = (
      <>
        <p className="small muted">Payment needs signal.</p>
        <button className="btn ghost small" onClick={() => { setPhase({ kind: 'loading' }); void load(); }}>Try again</button>
      </>
    );
  } else if (phase.kind === 'collecting') {
    const { started } = phase;
    body = (
      <>
        <div className="pay-amount num">{money(started.payment.amountCents, started.payment.currency)}</div>
        {started.payment.failureCode && <p className="note">The card saved at booking {DECLINE[started.payment.failureCode] ?? 'was declined'}. Take another card.</p>}
        {hasCardForm({ provider: started.payment.provider, publicKey: started.publicKey }) ? (
          <ProviderForm
            started={started}
            onDone={(pending) => {
              toast(pending ? 'Card accepted. Waiting for the bank…' : 'Card accepted. Confirming…');
              setCardSent(true);
              setPhase({ kind: 'ready', payments: [{ ...started.payment, failureCode: null }] });
              void load();
            }}
          />
        ) : (
          <TestCard busy={busy} onPay={() => void testCard('succeeded')} onDecline={() => void testCard('declined')} />
        )}
      </>
    );
  } else if (open && charging) {
    body = (
      <>
        <div className="pay-amount num">{money(open.amountCents, open.currency)}</div>
        <p className="small muted pay-row"><span className="spinner" />{cardSent || !open.savedCard ? 'Waiting for the bank to confirm…' : 'Charging the card saved at booking…'}</p>
        {open.provider === 'test' && <TestCard busy={busy} onPay={() => void testCard('succeeded')} onDecline={() => void testCard('declined')} />}
      </>
    );
  } else {
    body = (
      <>
        {open && <div className="pay-amount num">{money(open.amountCents, open.currency)}</div>}
        {open?.failureCode && <p className="note">{open.savedCard ? 'The card saved at booking' : 'The last card'} {DECLINE[open.failureCode] ?? 'was declined'}. Take another card.</p>}
        <button className="btn primary" disabled={busy} onClick={() => void start()}>{busy ? 'Opening…' : 'Take payment'}</button>
      </>
    );
  }

  return (
    <div className="card pay" aria-live="polite">
      <div className="section-title pay-label">Payment</div>
      {body}
      {problem && <p className="error" role="alert">{problem}</p>}
    </div>
  );
}

const isPaid = (p: Payment) => p.status === 'captured' || p.status === 'partially_refunded' || p.status === 'refunded';

/** The payment provider's own form, handed to the customer. */
function ProviderForm({ started, onDone }: { started: CreatePaymentResponse; onDone: (pending: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<CardForm | null>(null);
  const [ready, setReady] = useState({ ready: false, complete: false });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { clientSecret, publicKey, account } = started;
  const provider = started.payment.provider;

  useEffect(() => {
    let live = true;
    let mounted: CardForm | null = null;
    if (!box.current) return;
    mountCardForm(box.current, { provider, clientSecret, publicKey, account, purpose: 'pay' }, { primaryColor: '#0750c6', fontFamily: 'Inter, system-ui, sans-serif', radius: '12px' })
      .then((f) => {
        if (!live) return f.destroy();
        mounted = f;
        setForm(f);
        f.onChange(setReady);
      })
      .catch(() => live && setError('The card form could not load. Check the signal and try again.'));
    return () => {
      live = false;
      mounted?.destroy();
    };
  }, [provider, clientSecret, publicKey, account]);

  async function pay() {
    if (!form) return;
    setBusy(true);
    setError(null);
    // A dropped connection mid-charge is retried once: the provider confirms each payment only once.
    let r = await form.submit().catch(() => null);
    if (!r) r = await form.submit().catch(() => ({ ok: false as const, message: 'No signal. Check the connection and try again.' }));
    setBusy(false);
    if (r.ok) onDone(r.pending);
    else setError(r.message);
  }

  return (
    <div className="pay-form">
      <p className="small muted">Hand the phone to the customer to enter their card.</p>
      {!ready.ready && !error && <p className="pay-row small muted"><span className="spinner" aria-label="Loading the card form" />Loading the card form…</p>}
      <div ref={box} />
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn ok" disabled={busy || !form || !ready.complete} onClick={() => void pay()}>{busy ? 'Charging…' : `Pay ${money(started.payment.amountCents, started.payment.currency)}`}</button>
      <p className="small muted">Card details go straight to the payment provider. LUGSY never sees them.</p>
    </div>
  );
}

/** Staging and the demo: the test payment provider has no form, so a pretend card stands in. */
function TestCard({ busy, onPay, onDecline }: { busy: boolean; onPay: () => void; onDecline: () => void }) {
  return (
    <div className="pay-form">
      <p className="small muted">Test mode: no real card is charged.</p>
      <div className="row-actions">
        <button className="btn ok" disabled={busy} onClick={onPay}>Pay with test card</button>
        <button className="btn ghost small" disabled={busy} onClick={onDecline}>Decline</button>
      </div>
    </div>
  );
}
