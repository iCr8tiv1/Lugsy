/**
 * Customer and invitation messages against real Postgres (ADR 0028): what goes out on which channel,
 * consent and erasure, one send per event however often it is delivered, temporary and permanent
 * provider failures, outdated events, the tracking link, and tenancy.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer, eraseCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createInvitation, createPgTenancy, revokeInvitation, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { assignJob, createJob, recordProgress, transitionJob, trackingTarget } from '@lugsy/jobs';
import { createQuote, decideQuote } from '@lugsy/quote';
import { listJobMessages, sendInvitationEmail, sendJobMessage, TemporaryDeliveryError, type Delivery, type MessageChannels, type OutboundEmail, type OutboundSms } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const u = { boss: randomUUID(), tech: randomUUID(), outsider: randomUUID() };
const org = randomUUID();
const other = randomUUID();
type Who = keyof typeof u;
const links = { track: (t: string) => `https://track.example.com/#${t}`, staffApp: 'https://tech.example.com' };

async function as<T>(who: Who, fn: (tx: Tx, p: Principal) => Promise<T>, orgId = org): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(`${who} has no access: ${s.access.reason}`);
    return fn(s.tx, s.access.principal);
  });
}
/** What the workers do: system work inside the event's organization. */
const system = <T>(fn: (tx: Tx) => Promise<T>, orgId = org) => tenancy.forSystem({ orgId, correlationId: randomUUID() }, fn);
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

/** In-test senders (modules cannot import adapters): record what was sent, drop repeated keys. */
function channels(o: { email?: (m: OutboundEmail) => Delivery | null; sms?: (m: OutboundSms) => Delivery | null } = {}) {
  const emails: OutboundEmail[] = [];
  const texts: OutboundSms[] = [];
  const keys = new Set<string>();
  const c: MessageChannels = {
    email: {
      async send(m) {
        const r = o.email?.(m);
        if (r) return r;
        if (!keys.has(m.idempotencyKey)) emails.push(m);
        keys.add(m.idempotencyKey);
        return { ok: true, provider: 'test', ref: `ref-${emails.length}` };
      },
    },
    sms: {
      async send(m) {
        const r = o.sms?.(m);
        if (r) return r;
        if (!keys.has(m.idempotencyKey)) texts.push(m);
        keys.add(m.idempotencyKey);
        return { ok: true, provider: 'test', ref: `ref-${texts.length}` };
      },
    },
  };
  return { c, emails, texts };
}

beforeAll(async () => {
  await seedFixture(owner, {
    users: [
      { id: u.boss, displayName: 'Sam Ortiz' },
      { id: u.tech, displayName: 'Alex Rivera' },
      { id: u.outsider, displayName: 'Outsider' },
    ],
    organizations: [
      { id: org, name: 'Bay Tire Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: other, name: 'Other Co', kind: 'fleet_operator', planKey: 'fleet' },
    ],
    memberships: [
      { orgId: org, userId: u.boss, roleKeys: ['owner'] },
      { orgId: org, userId: u.tech, roleKeys: ['technician'] },
      { orgId: other, userId: u.outsider, roleKeys: ['owner'] },
    ],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: [] } });
    await publishRuleSet(tx, d.id, 1);
  });
});

async function bookedJob(contact: { email?: string | null; phone?: string | null; textsOk?: boolean } = { email: 'maria@example.com', phone: '+18135550142', textsOk: true }) {
  return as('boss', async (tx, p) => {
    const c = await createCustomer(tx, { name: 'Maria Lopez', marketingOk: false, allowDuplicate: true, ...contact });
    if (!c.ok) throw new Error('customer');
    const vehicle = await addVehicle(tx, c.customer.id, { make: 'Toyota', model: 'RAV4', frontTireSize: '225/65R17' });
    const location = await addLocation(tx, c.customer.id, { label: 'Home', address: { line1: '1 Bay St', city: 'Tampa', region: 'FL', postalCode: '33611', country: 'US' }, lat: 27.9, lng: -82.5 });
    const q = await createQuote(tx, { customerId: c.customer.id, vehicleId: vehicle?.id, tire: { description: 'Test tire 225/65R17', unitPriceCents: 15000 }, tireCount: 4 });
    if (!q.ok) throw new Error(q.reason);
    if (!(await decideQuote(tx, q.quote.id, 1, 'accepted')).ok) throw new Error('accept');
    const j = await createJob(tx, p, { quoteId: q.quote.id, locationId: location?.id ?? '', window: { start: hours(1), end: hours(3) } });
    if (!j.ok) throw new Error(j.reason);
    return { jobId: j.job.id, customerId: c.customer.id, version: j.job.version };
  });
}

const rows = async (jobId: string) =>
  (await owner.query<{ kind: string; channel: string; status: string; skip_reason: string | null; error_code: string | null }>(
    'select kind, channel, status, skip_reason, error_code from messages.messages where job_id = $1 order by channel', [jobId],
  )).rows;

describe('booking messages', () => {
  it('emails and texts a customer who agreed, with the tracking link, once per event', async () => {
    const { jobId } = await bookedJob();
    const { c, emails, texts } = channels();
    const eventId = randomUUID();
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId, kind: 'booking_confirmed', jobId, now: new Date() }))).toEqual({ email: 'sent', sms: 'sent' });
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'maria@example.com', senderName: 'Bay Tire Co', subject: "You're booked with Bay Tire Co", idempotencyKey: `lugsy-${eventId}-booking_confirmed-email` });
    expect(texts).toEqual([expect.objectContaining({ to: '+18135550142', idempotencyKey: `lugsy-${eventId}-booking_confirmed-sms` })]);
    const token = /#([A-Za-z0-9_-]{32})/.exec(emails[0]!.text)?.[1];
    expect(token).toBeDefined();
    expect(texts[0]!.text).toContain(`#${token}`);
    expect(await system((tx) => trackingTarget(tx, token!))).toEqual({ orgId: org, jobId });

    // Delivered again: nothing more is sent or recorded.
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId, kind: 'booking_confirmed', jobId, now: new Date() }))).toEqual({ email: 'already', sms: 'already' });
    expect([emails.length, texts.length]).toEqual([1, 1]);
    expect(await rows(jobId)).toEqual([
      { kind: 'booking_confirmed', channel: 'email', status: 'sent', skip_reason: null, error_code: null },
      { kind: 'booking_confirmed', channel: 'sms', status: 'sent', skip_reason: null, error_code: null },
    ]);
    // The events say what happened, with no address or words.
    const events = (await owner.query<{ event_type: string; payload: Record<string, unknown> }>(
      "select event_type, payload from core.event_log where aggregate_type = 'message' and payload->>'jobId' = $1 order by id", [jobId],
    )).rows;
    expect(events.map((e) => e.event_type)).toEqual(['message.sent', 'message.sent']);
    expect(JSON.stringify(events)).not.toMatch(/maria|8135550142|Bay Tire/i);
  });

  it('keeps one tracking link per job and names the technician on the way', async () => {
    const { jobId, version } = await bookedJob();
    const { c, emails } = channels();
    await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId, now: new Date() }));
    await as('boss', async (tx, p) => {
      const a = await assignJob(tx, p, jobId, { version, userId: u.tech });
      if (!a.ok) throw new Error(a.reason);
    });
    await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: new Date().toISOString() }, Date.now()));
    await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'on_the_way', jobId, now: new Date() }));
    expect(emails[1]!.subject).toBe('Alex is on the way');
    const token = (s: string) => /#([A-Za-z0-9_-]{32})/.exec(s)?.[1];
    expect(token(emails[1]!.text)).toBe(token(emails[0]!.text));
    expect((await owner.query('select count(*)::int as n from jobs.tracking_links where job_id = $1', [jobId])).rows[0].n).toBe(1);
  });

  it('texts only customers who agreed, and records why something was not sent', async () => {
    const noTexts = await bookedJob({ email: 'jo@example.com', phone: '+18135550111', textsOk: false });
    const noEmail = await bookedJob({ email: null, phone: '+18135550122', textsOk: true });
    const { c, emails, texts } = channels();
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId: noTexts.jobId, now: new Date() }))).toEqual({ email: 'sent', sms: 'skipped' });
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId: noEmail.jobId, now: new Date() }))).toEqual({ email: 'skipped', sms: 'sent' });
    expect([emails.length, texts.length]).toEqual([1, 1]);
    expect((await rows(noTexts.jobId)).find((r) => r.channel === 'sms')?.skip_reason).toBe('no_consent');
    expect((await rows(noEmail.jobId)).find((r) => r.channel === 'email')?.skip_reason).toBe('no_address');
    // Consent needs a number to go to.
    const noPhone = await bookedJob({ email: 'kim@example.com', phone: null, textsOk: true });
    expect((await owner.query('select texts_ok from booking.customers where id = $1', [noPhone.customerId])).rows[0].texts_ok).toBe(false);
  });

  it('sends nothing to an erased customer, and nothing when a channel is off', async () => {
    const { jobId, customerId } = await bookedJob();
    await as('boss', (tx) => eraseCustomer(tx, customerId));
    const { c, emails } = channels();
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId, now: new Date() }))).toEqual({ email: 'skipped', sms: 'skipped' });
    expect(emails).toHaveLength(0);
    expect((await rows(jobId)).map((r) => r.skip_reason)).toEqual(['customer_erased', 'customer_erased']);

    const second = await bookedJob();
    expect(await system((tx) => sendJobMessage(tx, { email: null, sms: null }, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId: second.jobId, now: new Date() }))).toEqual({ email: 'skipped', sms: 'skipped' });
    expect((await rows(second.jobId)).map((r) => r.skip_reason)).toEqual(['not_configured', 'not_configured']);
  });

  it('records nothing when the provider is busy, so the retry sends it with the same key', async () => {
    const { jobId } = await bookedJob({ email: 'busy@example.com', phone: null });
    let busy = true;
    const { c, emails } = channels({ email: () => (busy ? { ok: false, provider: 'test', permanent: false, code: '503' } : null) });
    const eventId = randomUUID();
    await expect(system((tx) => sendJobMessage(tx, c, links, { eventId, kind: 'booking_confirmed', jobId, now: new Date() }))).rejects.toBeInstanceOf(TemporaryDeliveryError);
    expect(await rows(jobId)).toEqual([]);
    // The tracking link rolled back with it, and is made again on the retry.
    expect((await owner.query('select count(*)::int as n from jobs.tracking_links where job_id = $1', [jobId])).rows[0].n).toBe(0);
    busy = false;
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId, kind: 'booking_confirmed', jobId, now: new Date() }))).toMatchObject({ email: 'sent' });
    expect(emails[0]!.idempotencyKey).toBe(`lugsy-${eventId}-booking_confirmed-email`);
  });

  it('records a permanent refusal as failed, with the provider code', async () => {
    const { jobId } = await bookedJob({ email: 'bounce@example.com', phone: null });
    const { c } = channels({ email: () => ({ ok: false, provider: 'test', permanent: true, code: '422:invalid_to' }) });
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId, now: new Date() }))).toMatchObject({ email: 'failed' });
    expect((await rows(jobId)).find((r) => r.channel === 'email')).toMatchObject({ status: 'failed', error_code: '422:invalid_to' });
  });

  it('does not send what is no longer true when the event is handled late', async () => {
    const { jobId, version } = await bookedJob();
    const { c, emails } = channels();
    // "On the way" for a job nobody is driving to.
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'on_the_way', jobId, now: new Date() }))).toEqual({ email: 'skipped', sms: 'skipped' });
    // A move to a window the job has since left.
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_moved', jobId, now: new Date(), windowStart: hours(30) }))).toEqual({ email: 'skipped', sms: 'skipped' });
    // A confirmation for a job already cancelled; the cancellation itself is sent.
    await as('boss', (tx, p) => transitionJob(tx, p, jobId, { to: 'cancelled', version, reason: 'customer_request' }));
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId, now: new Date() }))).toEqual({ email: 'skipped', sms: 'skipped' });
    expect(await system((tx) => sendJobMessage(tx, c, links, { eventId: randomUUID(), kind: 'booking_cancelled', jobId, now: new Date() }))).toEqual({ email: 'sent', sms: 'sent' });
    expect(emails.map((e) => e.subject)).toEqual(['Your appointment with Bay Tire Co was cancelled']);
    expect((await rows(jobId)).filter((r) => r.skip_reason === 'outdated')).toHaveLength(6);
  });

  it('lists what a job’s customer was sent, without addresses or words', async () => {
    const { jobId } = await bookedJob({ email: 'list@example.com', phone: '+18135550133', textsOk: false });
    await system((tx) => sendJobMessage(tx, channels().c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId, now: new Date() }));
    const items = await as('boss', (tx) => listJobMessages(tx, jobId));
    expect(items.map((i) => [i.kind, i.channel, i.status, i.skipReason])).toEqual([
      ['booking_confirmed', 'email', 'sent', null],
      ['booking_confirmed', 'sms', 'skipped', 'no_consent'],
    ]);
    expect(JSON.stringify(items)).not.toContain('list@example.com');
  });
});

describe('invitations', () => {
  it('emails the person invited, once, and nothing once the invitation is closed', async () => {
    const created = await as('boss', (tx, p) => createInvitation(tx, p, { email: 'newtech@example.com', roleKeys: ['technician'] }));
    if (!created.ok) throw new Error(created.reason);
    const { c, emails } = channels();
    const eventId = randomUUID();
    expect(await system((tx) => sendInvitationEmail(tx, c, links, { eventId, invitationId: created.invitation.id }))).toBe('sent');
    expect(await system((tx) => sendInvitationEmail(tx, c, links, { eventId, invitationId: created.invitation.id }))).toBe('already');
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'newtech@example.com', subject: 'Sam Ortiz invited you to Bay Tire Co on LUGSY' });
    expect(emails[0]!.text).toContain('as technician');
    expect(emails[0]!.text).toContain('https://tech.example.com');

    await as('boss', (tx, p) => revokeInvitation(tx, p, created.invitation.id));
    expect(await system((tx) => sendInvitationEmail(tx, c, links, { eventId: randomUUID(), invitationId: created.invitation.id }))).toBe('closed');
  });
});

describe('tenancy', () => {
  it('keeps messages and tracking links inside their organization, with row-level security forced', async () => {
    const { jobId } = await bookedJob();
    await system((tx) => sendJobMessage(tx, channels().c, links, { eventId: randomUUID(), kind: 'booking_confirmed', jobId, now: new Date() }));
    const seen = await as('outsider', async (tx) => ({
      messages: (await tx.query('select 1 from messages.messages where job_id = $1', [jobId])).rows.length,
      links: (await tx.query('select 1 from jobs.tracking_links where job_id = $1', [jobId])).rows.length,
    }), other);
    expect(seen).toEqual({ messages: 0, links: 0 });
    for (const table of ['messages', 'tracking_links']) {
      const r = await owner.query("select c.relrowsecurity rls, c.relforcerowsecurity forced from pg_class c where c.relname = $1", [table]);
      expect(r.rows[0]).toEqual({ rls: true, forced: true });
    }
    // Rows are never changed: the app role cannot update or delete them.
    const grants = await owner.query("select has_table_privilege('lugsy_app', 'messages.messages', 'update') u, has_table_privilege('lugsy_app', 'messages.messages', 'delete') d");
    expect(grants.rows[0]).toEqual({ u: false, d: false });
  });
});
