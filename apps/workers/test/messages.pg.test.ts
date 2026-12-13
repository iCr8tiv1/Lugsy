/**
 * Customer and invitation messages through the real relay (ADR 0028): booking a job emails and texts
 * the customer, "on the way" carries the tracking link, an invitation is emailed, and delivering the
 * same events again sends nothing twice.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addLocation, addVehicle, createCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createInvitation, createPgTenancy, createPgWorkerDb, type Principal, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { assignJob, createJob, recordProgress } from '@lugsy/jobs';
import { recordingEmail, recordingSms } from '@lugsy/messaging-adapter';
import { createTestPaymentsProvider } from '@lugsy/payments-adapter';
import { createQuote, decideQuote } from '@lugsy/quote';
import { memoryStorage } from '@lugsy/storage-adapter';
import { buildConsumers } from '../src/consumers';
import { relayOnce } from '../src/relay';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });
const db = createPgWorkerDb(owner, { allowPrivilegedLogin: true });
const email = recordingEmail();
const sms = recordingSms();
const consumers = buildConsumers({
  payments: createTestPaymentsProvider({ webhookSecret: 'whsec_messages_worker_01' }).provider,
  distributors: {},
  storage: memoryStorage(),
  messages: { channels: { email, sms }, links: { track: (t) => `https://track.example.com/#${t}`, staffApp: 'https://tech.example.com' }, now: () => new Date() },
});
const relay = () => relayOnce(db, consumers, { batchSize: 200, leaseSeconds: 60, maxAttempts: 3, now: () => Date.now(), random: () => 0 });

const u = { boss: randomUUID(), tech: randomUUID() };
const org = randomUUID();
async function as<T>(who: keyof typeof u, fn: (tx: Tx, p: Principal) => Promise<T>): Promise<T> {
  return tenancy.forOrg({ userId: u[who], orgId: org, correlationId: randomUUID() }, async (s) => {
    if (!s.access.ok) throw new Error(s.access.reason);
    return fn(s.tx, s.access.principal);
  });
}
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: u.boss, displayName: 'Sam Ortiz' }, { id: u.tech, displayName: 'Alex Rivera' }],
    organizations: [{ id: org, name: 'Messages Worker Co', kind: 'fleet_operator', planKey: 'fleet' }],
    memberships: [{ orgId: org, userId: u.boss, roleKeys: ['owner'] }, { orgId: org, userId: u.tech, roleKeys: ['technician'] }],
  });
  await as('boss', async (tx) => {
    const d = await createDraftRuleSet(tx, { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: [] } });
    await publishRuleSet(tx, d.id, 1);
  });
});
beforeEach(() => owner.query('delete from core.outbox'));

describe('messages from events', () => {
  it('tells the customer their job is booked and that the technician is on the way, once each', async () => {
    const { jobId, version } = await as('boss', async (tx, p) => {
      const c = ok(await createCustomer(tx, { name: 'Maria Lopez', email: 'maria.worker@example.com', phone: '+18135550177', textsOk: true, marketingOk: false, allowDuplicate: true }));
      const v = await addVehicle(tx, c.customer.id, { make: 'Toyota', model: 'RAV4' });
      const l = await addLocation(tx, c.customer.id, { address: { line1: '1 Bay St', city: 'Tampa', region: 'FL', postalCode: '33611', country: 'US' }, lat: 27.9, lng: -82.5 });
      const q = ok(await createQuote(tx, { customerId: c.customer.id, vehicleId: v?.id, tire: { description: 'Test tire', unitPriceCents: 15000 }, tireCount: 4 }));
      ok(await decideQuote(tx, q.quote.id, 1, 'accepted'));
      const job = ok(await createJob(tx, p, { quoteId: q.quote.id, locationId: l?.id ?? '', window: { start: hours(-1), end: hours(2) } })).job;
      return { jobId: job.id, version: job.version };
    });
    await relay();
    const mine = () => email.sent.filter((m) => m.to === 'maria.worker@example.com');
    expect(mine().map((m) => m.subject)).toEqual(["You're booked with Messages Worker Co"]);
    expect(sms.sent.filter((m) => m.to === '+18135550177')).toHaveLength(1);

    ok(await as('boss', (tx, p) => assignJob(tx, p, jobId, { version, userId: u.tech })));
    ok(await as('tech', (tx, p) => recordProgress(tx, p, jobId, { to: 'en_route', at: new Date().toISOString() }, Date.now())));
    await relay();
    expect(mine().map((m) => m.subject)).toEqual(["You're booked with Messages Worker Co", 'Alex is on the way']);
    expect(mine()[1]!.text).toMatch(/https:\/\/track\.example\.com\/#[A-Za-z0-9_-]{32}/);

    // Every event delivered again (as after a crash): the record stops a second send.
    await owner.query(
      `delete from core.event_deliveries d using core.event_log e
        where d.event_id = e.id and e.org_id = $1 and d.consumer like 'messages.%'`,
      [org],
    );
    await owner.query(
      `insert into core.outbox (event_id, occurred_at, topic)
       select id, occurred_at, event_type from core.event_log where org_id = $1 and event_type = 'job.status_changed'`,
      [org],
    );
    await relay();
    expect(mine()).toHaveLength(2);
    expect((await owner.query('select count(*)::int as n from messages.messages where job_id = $1', [jobId])).rows[0].n).toBe(4);
  });

  it('emails a person who is invited to join', async () => {
    ok(await as('boss', (tx, p) => createInvitation(tx, p, { email: 'new.tech@example.com', roleKeys: ['technician'] })));
    await relay();
    expect(email.sent.filter((m) => m.to === 'new.tech@example.com').map((m) => m.subject)).toEqual(['Sam Ortiz invited you to Messages Worker Co on LUGSY']);
  });
});
