/**
 * The whole API against real Postgres: HTTP → access pipeline → module → row-level security → events.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CreatePaymentResponse, Customer, CustomerDetail, CustomerPage, Job, JobLedger, JobPage, JobSite, Location, Payment, PaymentAccount, ProblemDetails, Quote, RuleSetVersion, RuleSetVersionList, Vehicle } from '@lugsy/contracts';
import { createPgTenancy } from '@lugsy/core';
import { signWebhook } from '@lugsy/payments-adapter';
import { seedFixture } from '@lugsy/core/testing';
import { TEST_WEBHOOK_SECRET, fixture, headers, ids, makeTestApp } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
beforeAll(() => seedFixture(owner, fixture));

const { app, payments, clock } = makeTestApp({ tenancy: createPgTenancy(owner, { allowPrivilegedLogin: true }), limits: { ipPerMinute: 10_000, userPerMinute: 10_000 } });

type Who = 'owner' | 'tech' | 'stranger';
const send = (method: string, path: string, who: Who, orgId: string, body?: unknown, key?: string) =>
  app.request(path, {
    method,
    headers: headers(who, orgId, key ? { 'idempotency-key': key } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const codeOf = async (res: Response) => ProblemDetails.parse(await res.json()).code;
const count = async (sql: string, values: unknown[]) => (await owner.query<{ n: number }>(sql, values)).rows[0]?.n;

const address = { line1: '88 Harbor St', city: 'Boston', region: 'MA', postalCode: '02210', country: 'US' };

describe('customers through the API', () => {
  it('books a customer, vehicle and location, and reads them back', async () => {
    const created = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Jordan Kim', phone: '+16175550142' }, 'flow-0000001');
    expect(created.status).toBe(201);
    const c = Customer.parse(await created.json());

    const v = await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { year: 2019, make: 'Honda', model: 'CR-V', frontTireSize: '235/65R17' }, 'flow-0000002');
    expect(v.status).toBe(201);
    const l = await send('POST', `/v1/customers/${c.id}/locations`, 'owner', ids.fleet, { label: 'Work', address, lat: 42.3505, lng: -71.0446 }, 'flow-0000003');
    expect(l.status).toBe(201);

    const detail = CustomerDetail.parse(await (await send('GET', `/v1/customers/${c.id}`, 'owner', ids.fleet)).json());
    expect(detail.vehicles[0]).toMatchObject({ make: 'Honda', frontTireSize: '235/65R17' });
    expect(detail.locations[0]).toMatchObject({ label: 'Work', lat: 42.3505, lng: -71.0446 });
  });

  it('creates once for a retried request, and refuses the key for a different one', async () => {
    const body = { name: 'Retry Riley', email: 'riley@retry.test' };
    const a = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, body, 'retry-0000001')).json());
    const again = await send('POST', '/v1/customers', 'owner', ids.fleet, body, 'retry-0000001');
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(Customer.parse(await again.json()).id).toBe(a.id);
    expect(await count("select count(*)::int as n from booking.customers where email = 'riley@retry.test'", [])).toBe(1);
    expect(await count("select count(*)::int as n from core.event_log where aggregate_id = $1", [a.id])).toBe(1);

    const other = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Someone Else' }, 'retry-0000001');
    expect(other.status).toBe(422);
    expect(await codeOf(other)).toBe('request.idempotency_key_reused');
  });

  it('creates once when two identical requests arrive together', async () => {
    const body = { name: 'Twin Request', email: 'twin@race.test' };
    const [r1, r2] = await Promise.all([
      send('POST', '/v1/customers', 'owner', ids.fleet, body, 'race-00000001'),
      send('POST', '/v1/customers', 'owner', ids.fleet, body, 'race-00000001'),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(Customer.parse(await r1.json()).id).toBe(Customer.parse(await r2.json()).id);
    expect(await count("select count(*)::int as n from booking.customers where email = 'twin@race.test'", [])).toBe(1);
  });

  it('refuses a stale update with 409 and accepts the current version', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Versioned Val' }, 'ver-00000001')).json());
    const ok = await send('PATCH', `/v1/customers/${c.id}`, 'owner', ids.fleet, { version: 1, marketingOk: true }, 'ver-00000002');
    expect(Customer.parse(await ok.json())).toMatchObject({ version: 2, marketingOk: true });
    const stale = await send('PATCH', `/v1/customers/${c.id}`, 'owner', ids.fleet, { version: 1, name: 'Val' }, 'ver-00000003');
    expect(stale.status).toBe(409);
    expect(await codeOf(stale)).toBe('customer.version_conflict');
  });

  it('keeps technicians from browsing or creating customers', async () => {
    const list = await send('GET', '/v1/customers?limit=5', 'tech', ids.fleet);
    expect(list.status).toBe(403);
    expect(ProblemDetails.parse(await list.json()).detail).toContain('customers.read');
    expect(CustomerPage.parse(await (await send('GET', '/v1/customers?limit=5', 'owner', ids.fleet)).json()).items.length).toBeGreaterThan(0);
    const create = await send('POST', '/v1/customers', 'tech', ids.fleet, { name: 'Nope' }, 'tech-00000001');
    expect(create.status).toBe(403);
    expect(await codeOf(create)).toBe('auth.permission_denied');
  });

  it('answers 404 for another organization’s customer, the same as a missing one', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Alpha Only' }, 'iso-00000001')).json());
    const fromSolo = await send('GET', `/v1/customers/${c.id}`, 'owner', ids.solo);
    expect(fromSolo.status).toBe(404);
    expect(await codeOf(fromSolo)).toBe('customer.not_found');
    const vehicle = await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.solo, { make: 'Ford' }, 'iso-00000002');
    expect(vehicle.status).toBe(404);
  });

  it('rejects malformed details with the field that is wrong', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Valid Vic' }, 'bad-00000001')).json());
    const res = await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { frontTireSize: '225-65-17' }, 'bad-00000002');
    expect(res.status).toBe(422);
    expect(ProblemDetails.parse(await res.json()).detail).toContain('body.frontTireSize');
    const phone = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Bad Phone', phone: '617-555-0100' }, 'bad-00000003');
    expect(ProblemDetails.parse(await phone.json()).detail).toContain('E.164');
  });

  it('warns about a likely duplicate and names the existing customer', async () => {
    const first = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Pat Dupe', phone: '+14155550100' }, 'dup-00000001')).json());
    const second = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Patricia Dupe', phone: '+14155550100' }, 'dup-00000002');
    expect(second.status).toBe(409);
    const p = ProblemDetails.parse(await second.json());
    expect(p.code).toBe('customer.possible_duplicate');
    expect(p.related).toEqual([{ type: 'customer', id: first.id }]);
    const anyway = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Patricia Dupe', phone: '+14155550100', allowDuplicate: true }, 'dup-00000003');
    expect(anyway.status).toBe(201);
  });

  it('records the request id on the events a request causes', async () => {
    const rid = '0190a000-0000-7000-8000-00000000c0de';
    const res = await app.request('/v1/customers', {
      method: 'POST',
      headers: headers('owner', ids.fleet, { 'idempotency-key': 'trace-0000001', 'x-request-id': rid }),
      body: JSON.stringify({ name: 'Traceable Tom' }),
    });
    const c = Customer.parse(await res.json());
    const ev = (await owner.query('select correlation_id, actor_kind from core.event_log where aggregate_id = $1', [c.id])).rows;
    expect(ev).toEqual([{ correlation_id: rid, actor_kind: 'user' }]);
  });

  it('corrects and removes a vehicle', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Fixer Fran' }, 'fix-00000001')).json());
    const v = await (await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { make: 'Nissan', frontTireSize: '215/60R16' }, 'fix-00000002')).json() as { id: string };
    const fixed = await send('PATCH', `/v1/customers/${c.id}/vehicles/${v.id}`, 'owner', ids.fleet, { version: 1, frontTireSize: '215/55R17' }, 'fix-00000003');
    expect(fixed.status).toBe(200);
    expect(await fixed.json()).toMatchObject({ frontTireSize: '215/55R17', version: 2 });
    const stale = await send('PATCH', `/v1/customers/${c.id}/vehicles/${v.id}`, 'owner', ids.fleet, { version: 1, make: 'Kia' }, 'fix-00000004');
    expect(await codeOf(stale)).toBe('vehicle.version_conflict');
    const removed = await send('DELETE', `/v1/customers/${c.id}/vehicles/${v.id}`, 'owner', ids.fleet, undefined, 'fix-00000005');
    expect(removed.status).toBe(200);
    expect(CustomerDetail.parse(await (await send('GET', `/v1/customers/${c.id}`, 'owner', ids.fleet)).json()).vehicles).toEqual([]);
  });

  it('erases a customer: owners only, explicit confirmation, and old stored responses stop replaying details', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Gone Gina', email: 'gina@gone.test' }, 'gone-0000001')).json());
    expect((await send('POST', `/v1/customers/${c.id}/erase`, 'tech', ids.fleet, { confirm: true }, 'gone-0000002')).status).toBe(403);
    expect((await send('POST', `/v1/customers/${c.id}/erase`, 'owner', ids.fleet, {}, 'gone-0000003')).status).toBe(422);

    const erased = await send('POST', `/v1/customers/${c.id}/erase`, 'owner', ids.fleet, { confirm: true }, 'gone-0000004');
    expect(erased.status).toBe(200);
    expect(Customer.parse(await erased.json())).toMatchObject({ name: 'Erased customer', email: null });

    const lateRetry = await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Gone Gina', email: 'gina@gone.test' }, 'gone-0000001');
    expect(lateRetry.status).toBe(410);
    expect(lateRetry.headers.get('content-type')).toContain('application/problem+json');
    expect(JSON.stringify(await lateRetry.json())).not.toContain('gina');

    const edit = await send('PATCH', `/v1/customers/${c.id}`, 'owner', ids.fleet, { version: 2, name: 'Gina' }, 'gone-0000005');
    expect(await codeOf(edit)).toBe('customer.erased');
    const found = CustomerPage.parse(await (await send('GET', '/v1/customers?search=gina', 'owner', ids.fleet)).json());
    expect(found.items.map((x) => x.id)).not.toContain(c.id);
  });

  it('asks for at least 3 characters to search', async () => {
    const res = await send('GET', '/v1/customers?search=ab', 'owner', ids.fleet);
    expect(res.status).toBe(422);
    expect(ProblemDetails.parse(await res.json()).detail).toContain('at least 3');
  });
});

describe('price lists and quotes through the API', () => {
  const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700 };

  it('publishes a price list, quotes with it, and accepts the quote once', async () => {
    const draft = RuleSetVersion.parse(await (await send('POST', '/v1/service-studio/rule-sets', 'owner', ids.fleet, { rules }, 'price-000001')).json());
    expect(draft).toMatchObject({ status: 'draft', rules: { quoteValidDays: 14 } });
    const published = await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, 'owner', ids.fleet, { version: draft.version }, 'price-000002');
    expect(RuleSetVersion.parse(await published.json()).status).toBe('published');
    const list = RuleSetVersionList.parse(await (await send('GET', '/v1/service-studio/rule-sets', 'owner', ids.fleet)).json());
    expect(list.publishedId).toBe(draft.id);

    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Quote Through Api' }, 'quote-000001')).json());
    const created = await send('POST', '/v1/quotes', 'owner', ids.fleet, { customerId: c.id, tire: { description: 'Continental TrueContact 205/55R16', unitPriceCents: 14800 }, tireCount: 4 }, 'quote-000002');
    expect(created.status).toBe(201);
    const q = Quote.parse(await created.json());
    expect(q.totalCents).toBe(82784);
    expect(q.pricedWith.ruleSetId).toBe(draft.id);

    const accept = await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', ids.fleet, { version: 1 }, 'quote-000003');
    expect(Quote.parse(await accept.json()).status).toBe('accepted');
    const again = await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', ids.fleet, { version: 2 }, 'quote-000004');
    expect(again.status).toBe(409);
    expect(await codeOf(again)).toBe('quote.accepted');

    // A technician cannot read quotes (no customer browsing), price, or publish.
    expect((await send('GET', `/v1/quotes/${q.id}`, 'tech', ids.fleet)).status).toBe(403);
    expect(await codeOf(await send('POST', '/v1/quotes', 'tech', ids.fleet, { customerId: c.id, tire: { description: 'x tire', unitPriceCents: 1 }, tireCount: 1 }, 'quote-000005'))).toBe('auth.permission_denied');
    expect(await codeOf(await send('POST', '/v1/service-studio/rule-sets', 'tech', ids.fleet, { rules }, 'price-000003'))).toBe('auth.permission_denied');
  });

  it('refuses to change a published price list', async () => {
    const list = RuleSetVersionList.parse(await (await send('GET', '/v1/service-studio/rule-sets', 'owner', ids.fleet)).json());
    const res = await send('PATCH', `/v1/service-studio/rule-sets/${list.publishedId}`, 'owner', ids.fleet, { version: 2, rules }, 'price-000004');
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('pricing.not_draft');
  });

  it('explains that a price list must be published before quoting', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.solo, { name: 'Solo Quote' }, 'solo-quote-01')).json());
    const res = await send('POST', '/v1/quotes', 'owner', ids.solo, { customerId: c.id, tire: { description: 'Some tire', unitPriceCents: 9000 }, tireCount: 2 }, 'solo-quote-02');
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('pricing.no_published_price_list');
  });
});

describe('jobs through the API', () => {
  const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

  it('books an accepted quote, assigns it, and the technician works it', async () => {
    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Job Through Api' }, 'job-0000001')).json());
    const v = Vehicle.parse(await (await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { make: 'Honda', model: 'Pilot' }, 'job-0000002')).json());
    const l = Location.parse(await (await send('POST', `/v1/customers/${c.id}/locations`, 'owner', ids.fleet, { address, lat: 42.35, lng: -71.05 }, 'job-0000003')).json());
    const q = Quote.parse(await (await send('POST', '/v1/quotes', 'owner', ids.fleet, { customerId: c.id, vehicleId: v.id, tire: { description: 'Pirelli Scorpion 245/60R18', unitPriceCents: 19900 }, tireCount: 4 }, 'job-0000004')).json());
    await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', ids.fleet, { version: 1 }, 'job-0000005');

    const window = { start: hours(30), end: hours(32) };
    const created = await send('POST', '/v1/jobs', 'owner', ids.fleet, { quoteId: q.id, locationId: l.id, window }, 'job-0000006');
    expect(created.status).toBe(201);
    const job = Job.parse(await created.json());
    expect(job).toMatchObject({ status: 'booked', totalCents: q.totalCents, window });

    const again = await send('POST', '/v1/jobs', 'owner', ids.fleet, { quoteId: q.id, locationId: l.id, window }, 'job-0000007');
    expect(await codeOf(again)).toBe('job.quote_already_booked');

    // Assignment needs the technician on shift for the whole window; candidates say who can take it.
    const before = await (await send('GET', `/v1/jobs/${job.id}/candidates`, 'owner', ids.fleet)).json() as { items: Array<{ userId: string; reason: string | null }> };
    expect(before.items.find((c) => c.userId === ids.tech)?.reason).toBe('no_shift');
    const noShift = await send('POST', `/v1/jobs/${job.id}/assign`, 'owner', ids.fleet, { version: job.version, userId: ids.tech }, 'job-0000008a');
    expect(await codeOf(noShift)).toBe('dispatch.no_shift');
    const shift = await send('POST', '/v1/shifts', 'owner', ids.fleet, { userId: ids.tech, start: hours(29), end: hours(37) }, 'job-0000008b');
    expect(shift.status).toBe(201);
    const after = await (await send('GET', `/v1/jobs/${job.id}/candidates`, 'owner', ids.fleet)).json() as { items: Array<{ userId: string; available: boolean }> };
    expect(after.items.find((c) => c.userId === ids.tech)?.available).toBe(true);
    expect(await codeOf(await send('GET', `/v1/jobs/${job.id}/site`, 'tech', ids.fleet))).toBe('job.not_assignee');
    const tooLong = await send('GET', `/v1/shifts?from=${encodeURIComponent(hours(0))}&to=${encodeURIComponent(hours(24 * 40))}`, 'owner', ids.fleet);
    expect(tooLong.status).toBe(422);
    expect(ProblemDetails.parse(await tooLong.json()).detail).toContain('31 days');
    const assigned = Job.parse(await (await send('POST', `/v1/jobs/${job.id}/assign`, 'owner', ids.fleet, { version: job.version, userId: ids.tech }, 'job-0000008')).json());
    const site = JobSite.parse(await (await send('GET', `/v1/jobs/${job.id}/site`, 'tech', ids.fleet)).json());
    expect(site.customer.name).toBe('Job Through Api');
    expect(site.location?.address.line1).toBe(address.line1);
    expect(assigned).toMatchObject({ status: 'assigned', assignedUserId: ids.tech });

    const techView = Job.parse(await (await send('GET', `/v1/jobs/${job.id}`, 'tech', ids.fleet)).json());
    expect(techView.nextStatuses).toEqual(['en_route']);
    const enRoute = await send('POST', `/v1/jobs/${job.id}/transitions`, 'tech', ids.fleet, { to: 'en_route', version: techView.version }, 'job-0000009');
    expect(Job.parse(await enRoute.json()).status).toBe('en_route');

    const mine = JobPage.parse(await (await send('GET', `/v1/jobs?assignedTo=me&from=${encodeURIComponent(hours(29))}`, 'tech', ids.fleet)).json());
    expect(mine.items.map((j) => j.id)).toContain(job.id);
  });

  it('names the problem with a move: missing reason, reserved status, or not allowed', async () => {
    const page = JobPage.parse(await (await send('GET', '/v1/jobs?status=en_route', 'owner', ids.fleet)).json());
    const job = page.items[0];
    if (!job) throw new Error('no job');
    const noReason = await send('POST', `/v1/jobs/${job.id}/transitions`, 'owner', ids.fleet, { to: 'on_hold', version: job.version }, 'move-0000001');
    expect(noReason.status).toBe(422);
    expect(ProblemDetails.parse(await noReason.json()).detail).toContain('needs a reason');
    const paid = await send('POST', `/v1/jobs/${job.id}/transitions`, 'owner', ids.fleet, { to: 'paid', version: job.version }, 'move-0000002');
    expect(await codeOf(paid)).toBe('job.transition_not_allowed');
    const tech = await send('POST', `/v1/jobs/${job.id}/transitions`, 'tech', ids.fleet, { to: 'on_hold', version: job.version, reason: 'weather' }, 'move-0000003');
    expect(tech.status).toBe(403);
    expect(ProblemDetails.parse(await tech.json()).detail).toContain('jobs.manage');
  });
});

describe('payments through the API', () => {
  const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const deliver = (hook: { rawBody: string; headers: Record<string, string> }) =>
    app.request('/webhooks/payments', { method: 'POST', headers: { 'content-type': 'application/json', ...hook.headers }, body: hook.rawBody });

  it('connects an account, takes payment for an installed job, books it from the signed webhook, and refunds', async () => {
    expect(await codeOf(await send('PUT', '/v1/payments/account', 'owner', ids.fleet, { accountRef: 'acct_test_missing' }, 'pay-0000001'))).toBe('payment.account_not_found');
    expect((await send('PUT', '/v1/payments/account', 'tech', ids.fleet, { accountRef: 'acct_test_enabled' }, 'pay-0000002')).status).toBe(403);
    const account = PaymentAccount.parse(await (await send('PUT', '/v1/payments/account', 'owner', ids.fleet, { accountRef: 'acct_test_enabled' }, 'pay-0000003')).json());
    expect(account).toMatchObject({ provider: 'test', chargesEnabled: true });

    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Pays Through Api' }, 'pay-0000004')).json());
    const l = Location.parse(await (await send('POST', `/v1/customers/${c.id}/locations`, 'owner', ids.fleet, { address, lat: 42.35, lng: -71.05 }, 'pay-0000005')).json());
    const v = Vehicle.parse(await (await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { make: 'Mazda', model: 'CX-5' }, 'pay-0000005v')).json());
    const q = Quote.parse(await (await send('POST', '/v1/quotes', 'owner', ids.fleet, { customerId: c.id, vehicleId: v.id, tire: { description: 'Goodyear Assurance 215/55R17', unitPriceCents: 12900 }, tireCount: 2 }, 'pay-0000006')).json());
    await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', ids.fleet, { version: 1 }, 'pay-0000007');
    await send('POST', '/v1/shifts', 'owner', ids.fleet, { userId: ids.tech, start: hours(100), end: hours(108) }, 'pay-0000008');
    let job = Job.parse(await (await send('POST', '/v1/jobs', 'owner', ids.fleet, { quoteId: q.id, locationId: l.id, window: { start: hours(101), end: hours(103) } }, 'pay-0000009')).json());

    expect(await codeOf(await send('POST', `/v1/jobs/${job.id}/payments`, 'tech', ids.fleet, undefined, 'pay-0000010'))).toBe('payment.job_not_payable');
    job = Job.parse(await (await send('POST', `/v1/jobs/${job.id}/assign`, 'owner', ids.fleet, { version: job.version, userId: ids.tech }, 'pay-0000011')).json());
    for (const [i, to] of (['en_route', 'on_site', 'installed'] as const).entries()) {
      job = Job.parse(await (await send('POST', `/v1/jobs/${job.id}/transitions`, 'tech', ids.fleet, { to, version: job.version }, `pay-00000t${i}`)).json());
    }

    const created = await send('POST', `/v1/jobs/${job.id}/payments`, 'tech', ids.fleet, undefined, 'pay-0000012');
    expect(created.status).toBe(201);
    const { payment, clientSecret } = CreatePaymentResponse.parse(await created.json());
    expect(payment).toMatchObject({ status: 'pending', amountCents: job.totalCents });
    expect(clientSecret).toMatch(/_secret_/);
    const ref = `test_pi_${payment.id.replace(/-/g, '')}`; // the test provider's reference for this payment

    // The webhook: unsigned, tampered and stale deliveries are refused; a good one is applied once.
    const good = payments.paymentWebhook(ref, 'succeeded', clock.now);
    expect((await deliver({ rawBody: good.rawBody, headers: {} })).status).toBe(400);
    expect((await deliver({ rawBody: good.rawBody.replace(String(job.totalCents), '1'), headers: good.headers })).status).toBe(400);
    expect((await deliver(payments.paymentWebhook(ref, 'succeeded', clock.now - 10 * 60_000))).status).toBe(400);
    const applied = await deliver(good);
    expect([applied.status, ((await applied.json()) as { result: string }).result]).toEqual([200, 'applied']);
    expect(((await (await deliver(good)).json()) as { result: string }).result).toBe('duplicate');
    // Signed, for this organization, but for a payment this database has never seen: retried later, not dropped.
    const stray = payments.paymentWebhook(ref, 'succeeded', clock.now);
    const strayBody = stray.rawBody.replace(ref, 'test_pi_not_ours');
    const later = await deliver({ rawBody: strayBody, headers: { 'stripe-signature': signWebhook(TEST_WEBHOOK_SECRET, strayBody, Math.floor(clock.now / 1000)) } });
    expect([later.status, await codeOf(later)]).toEqual([503, 'webhook.retry_later']);
    const strayId = (JSON.parse(strayBody) as { id: string }).id;
    expect(await count('select count(*)::int n from money.provider_events where event_id = $1', [strayId])).toBe(0);

    expect(Job.parse(await (await send('GET', `/v1/jobs/${job.id}`, 'owner', ids.fleet)).json()).status).toBe('paid');
    expect((await send('GET', `/v1/jobs/${job.id}/ledger`, 'tech', ids.fleet)).status).toBe(403);
    const ledger = JobLedger.parse(await (await send('GET', `/v1/jobs/${job.id}/ledger`, 'owner', ids.fleet)).json());
    expect(ledger.totals).toEqual({ debitCents: job.totalCents, creditCents: job.totalCents });
    expect(await codeOf(await send('POST', `/v1/jobs/${job.id}/payments`, 'tech', ids.fleet, undefined, 'pay-0000013'))).toBe('payment.already_paid');

    expect((await send('POST', `/v1/payments/${payment.id}/refunds`, 'tech', ids.fleet, { amountCents: 100, reason: 'other' }, 'pay-0000014')).status).toBe(403);
    const tooMuch = await send('POST', `/v1/payments/${payment.id}/refunds`, 'owner', ids.fleet, { amountCents: job.totalCents + 1, reason: 'other' }, 'pay-0000015');
    expect(await codeOf(tooMuch)).toBe('refund.exceeds_refundable');
    const refunded = await send('POST', `/v1/payments/${payment.id}/refunds`, 'owner', ids.fleet, { amountCents: 2500, reason: 'service_issue' }, 'pay-0000016');
    expect(refunded.status).toBe(202);
    const refund = Payment.parse(await refunded.json()).refunds[0];
    expect(refund).toMatchObject({ amountCents: 2500, status: 'requested' });
    expect(await count("select count(*)::int n from core.event_log where org_id = $1 and event_type = 'refund.requested' and aggregate_id = $2", [ids.fleet, refund?.id])).toBe(1);
    expect(await codeOf(await send('GET', `/v1/jobs/${job.id}/payments`, 'owner', ids.solo))).toBe('job.not_found');
    expect(await codeOf(await send('GET', `/v1/jobs/${job.id}/ledger`, 'owner', ids.solo))).toBe('job.not_found');
  });
});
