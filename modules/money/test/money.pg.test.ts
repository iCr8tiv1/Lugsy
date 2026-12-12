/**
 * Payments, refunds and the ledger against real Postgres. The provider is an in-test gateway; webhook
 * signatures are tested in the payments adapter and the API end-to-end suite.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { assignTechnician, createShift } from '@lugsy/dispatch';
import { createJob, getJob, transitionJob } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import {
  applyProviderEvent,
  createPayment,
  ledgerForJob,
  listJobPayments,
  processRefund,
  requestRefund,
  setProviderAccount,
  type PaymentGateway,
  type ProviderEvent,
} from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), tech: randomUUID(), books: randomUUID() };
const org = randomUUID();
const other = randomUUID();
type Who = keyof typeof u;
async function as<T>(who: Who, fn: (tx: Tx, p: Principal) => Promise<T>, orgId = org): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(`${who}: ${s.access.reason}`);
    return fn(s.tx, s.access.principal);
  });
}
const system = <T>(fn: (tx: Tx) => Promise<T>, orgId = org) => tenancy.forSystem({ orgId, correlationId: randomUUID() }, fn);
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};

/** An in-test provider: idempotent on LUGSY ids, with switchable refund behaviour. */
function gateway() {
  let refundMode: 'pending' | 'succeeded' | 'failed' | 'temporary_error' | 'permanent_error' = 'pending';
  const calls = { create: 0, refund: 0 };
  const g: PaymentGateway = {
    key: 'test',
    async createPayment(i) {
      calls.create += 1;
      return { providerRef: `pi_${i.paymentId}`, clientSecret: `pi_${i.paymentId}_secret` };
    },
    async refund(i) {
      calls.refund += 1;
      if (refundMode === 'temporary_error') throw new Error('connection reset');
      if (refundMode === 'permanent_error') throw Object.assign(new Error('Charge already refunded'), { name: 'ProviderError', status: 400, code: 'charge_already_refunded' });
      return { providerRef: `re_${i.refundId}`, status: refundMode === 'failed' ? 'failed' : refundMode, ...(refundMode === 'failed' ? { failureCode: 'expired_or_canceled_card' } : {}) };
    },
    async paymentSecret(providerRef) {
      return `${providerRef}_secret`;
    },
    async setupCard(i) {
      return { setupRef: `seti_${i.setupId}`, customerRef: `cus_${i.setupId}`, clientSecret: `seti_${i.setupId}_secret` };
    },
    async cardSetupSecret(ref) {
      return `${ref}_secret`;
    },
    async cardSetupStatus() {
      return { status: 'incomplete', paymentMethodRef: null };
    },
    async accountStatus(ref) {
      return ref === 'acct_ok' ? { exists: true, chargesEnabled: true } : ref === 'acct_restricted' ? { exists: true, chargesEnabled: false } : { exists: false, chargesEnabled: false };
    },
  };
  return { g, calls, setRefund: (m: typeof refundMode) => (refundMode = m) };
}
const gw = gateway();

const base = Date.now() + 40 * 86_400_000;
const at = (h: number) => new Date(base + h * 3_600_000).toISOString();
let slot = 0;

beforeAll(async () => {
  await seedFixture(owner, {
    users: Object.entries(u).map(([name, id]) => ({ id, displayName: name })),
    organizations: [
      { id: org, name: 'Money Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Other Money Co', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.tech, roleKeys: ['technician'] },
      { orgId: org, userId: u.books, roleKeys: ['bookkeeper'] },
      { orgId: other, userId: u.boss, roleKeys: ['owner'] },
    ],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
    await publishRuleSet(tx, d.id, 1);
  });
  ok(await as('boss', (tx) => createShift(tx, { userId: u.tech, start: at(0), end: at(16) })));
});

/** A job worked all the way to installed: 4 × $148 tires, total $827.84. */
async function installedJob(opts: { stopAt?: 'assigned' } = {}): Promise<{ jobId: string; total: number }> {
  slot += 1;
  const window = { start: at(slot * 0.5), end: at(slot * 0.5 + 0.5) };
  const jobId = await as('boss', async (tx, p) => {
    const c = ok(await createCustomer(tx, { name: 'Paying Customer', marketingOk: false, allowDuplicate: true }));
    const v = await addVehicle(tx, c.customer.id, { make: 'Subaru', model: 'Forester', frontTireSize: '225/60R17' });
    const l = await addLocation(tx, c.customer.id, { address: { line1: '5 Money St', city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, lat: 42.35, lng: -71.05 });
    const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Michelin CrossClimate2 225/60R17', unitPriceCents: 14800 }, tireCount: 4 }));
    ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
    const job = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window })).job;
    return ok(await assignTechnician(tx, p, job.id, { version: job.version, userId: u.tech })).job.id;
  });
  if (opts.stopAt === 'assigned') return { jobId, total: 0 };
  for (const to of ['en_route', 'on_site', 'installed'] as const) {
    const j = await as('tech', (tx, p) => getJob(tx, p, jobId));
    ok(await as('tech', (tx, p) => transitionJob(tx, p, jobId, { to, version: j?.version ?? 0 })));
  }
  const j = await as('boss', (tx, p) => getJob(tx, p, jobId));
  return { jobId, total: j?.totalCents ?? 0 };
}
const succeeded = (providerRef: string, amountCents: number, eventId = `evt_${randomUUID()}`, accountRef: string | null = 'acct_ok'): ProviderEvent => ({
  kind: 'payment_succeeded', eventId, orgId: org, lugsyId: null, accountRef, providerRef, amountCents, currency: 'USD',
});

describe('connecting a payment account', () => {
  it('refuses an account the provider does not know, and remembers whether it can take charges', async () => {
    expect(await as('boss', (tx) => setProviderAccount(tx, gw.g, 'acct_nope'))).toEqual({ ok: false, reason: 'account_not_found' });
    expect(ok(await as('boss', (tx) => setProviderAccount(tx, gw.g, 'acct_restricted'))).account.chargesEnabled).toBe(false);
    const { jobId } = await installedJob();
    expect(await as('tech', (tx) => createPayment(tx, gw.g, jobId))).toEqual({ ok: false, reason: 'account_not_enabled' });
    expect(ok(await as('boss', (tx) => setProviderAccount(tx, gw.g, 'acct_ok'))).account).toMatchObject({ provider: 'test', accountRef: 'acct_ok', chargesEnabled: true });
  });
});

describe('taking payment', () => {
  it('starts a payment for the job total, and asking again returns the same payment and secret', async () => {
    const { jobId, total } = await installedJob();
    expect(total).toBe(82784);
    const first = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    expect(first.payment).toMatchObject({ jobId, status: 'pending', amountCents: 82784, currency: 'USD', refundedCents: 0, provider: 'test' });
    const again = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    expect([again.payment.id, again.clientSecret]).toEqual([first.payment.id, first.clientSecret]);
    expect((await owner.query('select count(*)::int n from money.payments where job_id = $1', [jobId])).rows[0]?.n).toBe(1);
  });

  it('starts one payment when two devices ask at the same moment', async () => {
    const { jobId } = await installedJob();
    const [a, b] = await Promise.all([as('tech', (tx) => createPayment(tx, gw.g, jobId)), as('boss', (tx) => createPayment(tx, gw.g, jobId))]);
    expect(ok(a).payment.id).toBe(ok(b).payment.id);
  });

  it('refuses a job that is not installed yet', async () => {
    const { jobId } = await installedJob({ stopAt: 'assigned' });
    expect(await as('tech', (tx) => createPayment(tx, gw.g, jobId))).toEqual({ ok: false, reason: 'job_not_payable', status: 'assigned' });
  });
});

describe('when the provider confirms', () => {
  it('captures once, posts a balanced ledger, and marks the job paid as a system action', async () => {
    const { jobId, total } = await installedJob();
    const { payment } = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    const event = succeeded(`pi_${payment.id}`, total);
    expect(await system((tx) => applyProviderEvent(tx, 'test', event))).toBe('applied');
    expect(await system((tx) => applyProviderEvent(tx, 'test', event))).toBe('duplicate');
    expect(await system((tx) => applyProviderEvent(tx, 'test', succeeded(`pi_${payment.id}`, total)))).toBe('already_applied');

    const [p] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(p?.status).toBe('captured');
    const job = await as('boss', (tx, pr) => getJob(tx, pr, jobId));
    expect(job?.status).toBe('paid');
    const paidEvent = (await owner.query("select actor_kind, payload from core.event_log where aggregate_id = $1 and event_type = 'job.status_changed' order by id desc limit 1", [jobId])).rows[0];
    expect(paidEvent).toMatchObject({ actor_kind: 'system', payload: { from: 'installed', to: 'paid', reason: { code: 'payment_captured' } } });

    const ledger = await as('boss', (tx) => ledgerForJob(tx, jobId));
    expect(ledger.totals).toEqual({ debitCents: total, creditCents: total });
    expect(ledger.entries.map((e) => [e.account, e.debitCents, e.creditCents])).toEqual([
      ['asset.provider_clearing', 82784, 0],
      ['revenue.tires', 0, 59200],
      ['revenue.service', 0, 14000],
      ['revenue.fees', 0, 5300],
      ['liability.sales_tax', 0, 4284],
    ]);
    expect(await as('tech', (tx) => createPayment(tx, gw.g, jobId))).toEqual({ ok: false, reason: 'already_paid' });
  });

  it('never books an amount it did not ask for', async () => {
    const { jobId, total } = await installedJob();
    const { payment } = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    expect(await system((tx) => applyProviderEvent(tx, 'test', succeeded(`pi_${payment.id}`, total - 1)))).toBe('amount_mismatch');
    const [p] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(p).toMatchObject({ status: 'pending', failureCode: 'amount_mismatch' });
    expect((await as('boss', (tx) => ledgerForJob(tx, jobId))).entries).toEqual([]);
  });

  it('records a failed attempt and keeps the same payment open for another card', async () => {
    const { jobId, total } = await installedJob();
    const first = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    const failed: ProviderEvent = { kind: 'payment_failed', eventId: `evt_${randomUUID()}`, orgId: org, lugsyId: first.payment.id, accountRef: 'acct_ok', providerRef: `pi_${first.payment.id}`, failureCode: 'insufficient_funds' };
    expect(await system((tx) => applyProviderEvent(tx, 'test', failed))).toBe('applied');
    const retry = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    expect([retry.payment.id, retry.clientSecret, retry.payment.status, retry.payment.failureCode]).toEqual([first.payment.id, first.clientSecret, 'pending', 'insufficient_funds']);
    expect(await system((tx) => applyProviderEvent(tx, 'test', succeeded(`pi_${first.payment.id}`, total)))).toBe('applied');
    const payments = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(payments.map((p) => [p.status, p.failureCode])).toEqual([['captured', null]]);
    // A late failure for an attempt made before the success changes nothing.
    expect(await system((tx) => applyProviderEvent(tx, 'test', { ...failed, eventId: `evt_${randomUUID()}` }))).toBe('out_of_order');
  });

  it('never acts on an event from a different connected account than the payment was made on', async () => {
    const { jobId, total } = await installedJob();
    const { payment } = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    expect(await system((tx) => applyProviderEvent(tx, 'test', succeeded(`pi_${payment.id}`, total, undefined, 'acct_someone_else')))).toBe('account_mismatch');
    expect((await as('boss', (tx) => listJobPayments(tx, jobId)))[0]?.status).toBe('pending');
  });

  it('ignores another organization’s payment, even with a valid-looking event', async () => {
    const { jobId, total } = await installedJob();
    const { payment } = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    expect(await system((tx) => applyProviderEvent(tx, 'test', succeeded(`pi_${payment.id}`, total)), other)).toBe('unknown_payment');
    expect(await as('boss', (tx) => listJobPayments(tx, jobId), other)).toEqual([]);
  });
});

describe('refunds', () => {
  async function paidJob() {
    const { jobId, total } = await installedJob();
    const { payment } = ok(await as('tech', (tx) => createPayment(tx, gw.g, jobId)));
    await system((tx) => applyProviderEvent(tx, 'test', succeeded(`pi_${payment.id}`, total)));
    return { jobId, total, paymentId: payment.id };
  }

  it('records the request, sends it once, and books it when the provider confirms', async () => {
    gw.setRefund('pending');
    const { jobId, total, paymentId } = await paidJob();
    expect(await as('books', (tx, p) => requestRefund(tx, p, paymentId, { amountCents: total + 1, reason: 'customer_request' }))).toEqual({ ok: false, reason: 'exceeds_refundable', availableCents: total });
    const requested = ok(await as('books', (tx, p) => requestRefund(tx, p, paymentId, { amountCents: 5000, reason: 'service_issue' })));
    const refund = requested.payment.refunds[0];
    expect(refund).toMatchObject({ amountCents: 5000, status: 'requested', reason: 'service_issue' });
    // A request still in flight counts against what is left.
    expect(await as('books', (tx, p) => requestRefund(tx, p, paymentId, { amountCents: total - 4999, reason: 'other' }))).toEqual({ ok: false, reason: 'exceeds_refundable', availableCents: total - 5000 });

    const before = gw.calls.refund;
    expect(await system((tx) => processRefund(tx, gw.g, refund?.id ?? ''))).toBe('sent');
    expect(await system((tx) => processRefund(tx, gw.g, refund?.id ?? ''))).toBe('already_sent');
    expect(gw.calls.refund).toBe(before + 1);

    const confirm: ProviderEvent = { kind: 'refund_succeeded', eventId: `evt_${randomUUID()}`, orgId: org, lugsyId: null, accountRef: 'acct_ok', providerRef: `re_${refund?.id}`, amountCents: 5000 };
    expect(await system((tx) => applyProviderEvent(tx, 'test', confirm))).toBe('applied');
    expect(await system((tx) => applyProviderEvent(tx, 'test', { ...confirm, eventId: `evt_${randomUUID()}` }))).toBe('already_applied');
    const [p] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(p).toMatchObject({ status: 'partially_refunded', refundedCents: 5000 });
    const ledger = await as('boss', (tx) => ledgerForJob(tx, jobId));
    expect(ledger.entries.slice(-2).map((e) => [e.account, e.debitCents, e.creditCents])).toEqual([['revenue.refunds', 5000, 0], ['asset.provider_clearing', 0, 5000]]);
    expect(ledger.totals.debitCents).toBe(ledger.totals.creditCents);
  });

  it('settles at once when the provider refunds immediately, and fully refunded reads refunded', async () => {
    gw.setRefund('succeeded');
    const { jobId, total, paymentId } = await paidJob();
    const r = ok(await as('boss', (tx, p) => requestRefund(tx, p, paymentId, { amountCents: total, reason: 'wrong_tire' }))).payment.refunds[0];
    expect(await system((tx) => processRefund(tx, gw.g, r?.id ?? ''))).toBe('succeeded');
    const [p] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(p).toMatchObject({ status: 'refunded', refundedCents: total });
    expect(await as('boss', (tx, pr) => requestRefund(tx, pr, paymentId, { amountCents: 1, reason: 'other' }))).toEqual({ ok: false, reason: 'not_refundable', status: 'refunded' });
    // The provider later reporting that refund failed is left for a person, not silently reversed.
    const lateFailure: ProviderEvent = { kind: 'refund_failed', eventId: `evt_${randomUUID()}`, orgId: org, lugsyId: r?.id ?? null, accountRef: 'acct_ok', providerRef: `re_${r?.id}`, failureCode: 'lost_or_stolen_card' };
    expect(await system((tx) => applyProviderEvent(tx, 'test', lateFailure))).toBe('out_of_order');
  });

  it('settles a refund the provider confirms before the worker has recorded its reference', async () => {
    const { jobId, paymentId } = await paidJob();
    const r = ok(await as('boss', (tx, p) => requestRefund(tx, p, paymentId, { amountCents: 700, reason: 'other' }))).payment.refunds[0];
    const early: ProviderEvent = { kind: 'refund_succeeded', eventId: `evt_${randomUUID()}`, orgId: org, lugsyId: r?.id ?? null, accountRef: 'acct_ok', providerRef: 're_from_provider', amountCents: 700 };
    expect(await system((tx) => applyProviderEvent(tx, 'test', early))).toBe('applied');
    const calls = gw.calls.refund;
    expect(await system((tx) => processRefund(tx, gw.g, r?.id ?? ''))).toBe('already_sent');
    expect(gw.calls.refund).toBe(calls);
    expect((await as('boss', (tx) => listJobPayments(tx, jobId)))[0]).toMatchObject({ status: 'partially_refunded', refundedCents: 700 });
  });

  it('retries a temporary provider error and fails a permanent refusal without booking anything', async () => {
    const { jobId, paymentId } = await paidJob();
    const r = ok(await as('boss', (tx, p) => requestRefund(tx, p, paymentId, { amountCents: 1000, reason: 'customer_request' }))).payment.refunds[0];
    gw.setRefund('temporary_error');
    await expect(system((tx) => processRefund(tx, gw.g, r?.id ?? ''))).rejects.toThrow('connection reset');
    gw.setRefund('permanent_error');
    expect(await system((tx) => processRefund(tx, gw.g, r?.id ?? ''))).toBe('failed');
    const [p] = await as('boss', (tx) => listJobPayments(tx, jobId));
    expect(p).toMatchObject({ status: 'captured', refundedCents: 0 });
    expect(p?.refunds[0]).toMatchObject({ status: 'failed', failureCode: 'charge_already_refunded' });
    expect((await as('boss', (tx) => ledgerForJob(tx, jobId))).entries.filter((e) => e.account === 'revenue.refunds')).toEqual([]);
    gw.setRefund('pending');
  });

  it('keeps the ledger append-only', async () => {
    const { jobId } = await paidJob();
    await expect(as('boss', (tx) => tx.query("update money.ledger_entries set debit_cents = 1 where job_id = $1", [jobId]))).rejects.toThrow();
  });
});
