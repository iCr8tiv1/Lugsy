/**
 * The whole API against real Postgres: HTTP → access pipeline → module → row-level security → events.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Board, DispatchSettings, JobException, SupplierOrder, DistributorAccount, StockLocation, OnHand, Invitation, Member, MyInvitations, MyOrganization, Organization, BookingOffers, BookingPage, BookingSite, BookingWindows, CreatedOnlineBooking, GeocodedAddress, OnlineBooking, TireOffer, CreatePaymentResponse, Customer, CustomerDetail, CustomerPage, Job, JobLedger, JobPage, JobSite, Location, Payment, PaymentAccount, ProblemDetails, Quote, RuleSetVersion, RuleSetVersionList, Vehicle } from '@lugsy/contracts';
import { createPgTenancy } from '@lugsy/core';
import { localDay, nextDay, windowGrid } from '@lugsy/dispatch';
import { testGeocoder } from '@lugsy/maps-adapter';
import { signWebhook } from '@lugsy/payments-adapter';
import { seedFixture } from '@lugsy/core/testing';
import { TEST_WEBHOOK_SECRET, fixture, headers, ids, makeTestApp } from './harness';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 6 });
afterAll(() => owner.end());
beforeAll(() => seedFixture(owner, fixture));

const { app, payments, clock } = makeTestApp({ tenancy: createPgTenancy(owner, { allowPrivilegedLogin: true }), limits: { ipPerMinute: 10_000, userPerMinute: 10_000, bookingsPerMinute: 10_000 } });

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
  // This organization records no checklist on site (the field-work suite covers the standard one).
  const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, checklist: { steps: [] } };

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
    // The list carries what an office scans by: who, roughly where, and who is on it. Never the street.
    expect(mine.items.find((j) => j.id === job.id)).toMatchObject({ customerName: 'Job Through Api', city: 'Boston', assigneeName: 'Tess Tech' });
    expect(JSON.stringify(mine)).not.toContain(address.line1);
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
    const { payment, clientSecret, publicKey, account: formAccount } = CreatePaymentResponse.parse(await created.json());
    expect(payment).toMatchObject({ status: 'pending', amountCents: job.totalCents, savedCard: false });
    expect([publicKey, formAccount]).toEqual([null, null]); // the test provider has no card form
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
    expect(await codeOf(await send('POST', `/v1/jobs/${job.id}/payments/test-complete`, 'tech', ids.fleet, {}, 'pay-0000013t'))).toBe('payment.not_pending');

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

describe('online booking', () => {
  const org = '0190a000-0000-7000-8000-0000000000f5';
  const zone = 'America/New_York';
  const slug = 'echo-tires';
  const pub = (method: string, path: string, body?: unknown, key?: string) =>
    app.request(path, { method, headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const base = `/v1/public/booking/${slug}`;
  let day = '';
  let grid: Array<{ start: number; end: number }> = [];
  const win = (i: number) => ({ start: new Date(grid[i]?.start ?? 0).toISOString(), end: new Date(grid[i]?.end ?? 0).toISOString() });
  let offer: TireOffer;
  let total = 0;
  const contact = { name: 'Riley Online', phone: '+16175550199', email: 'riley@example.test' };
  const vehicle = { year: 2021, make: 'Toyota', model: 'RAV4', tireSize: '225/65R17' };
  const location = { address, lat: 42.35, lng: -71.05, siteNotes: 'Driveway' };
  const booking = (i: number, extra: Record<string, unknown> = {}) => ({ offerId: offer.id, tireCount: 4, vehicle, location, window: win(i), contact, quotedTotalCents: total, ...extra });
  const setupRefOf = async (bookingId: string) => {
    const r = await owner.query<{ setup_ref: string }>('select s.setup_ref from money.card_setups s join booking.online_bookings b on b.card_setup_id = s.id where b.id = $1', [bookingId]);
    return r.rows[0]?.setup_ref ?? '';
  };

  beforeAll(async () => {
    await seedFixture(owner, {
      users: [],
      organizations: [{ id: org, name: 'Echo Online Tires', kind: 'fleet_operator', planKey: 'fleet' }],
      memberships: [{ orgId: org, userId: ids.owner, roleKeys: ['owner'] }, { orgId: org, userId: ids.tech, roleKeys: ['technician'] }],
    });
    const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: [] } };
    const draft = RuleSetVersion.parse(await (await send('POST', '/v1/service-studio/rule-sets', 'owner', org, { rules }, 'ob-rules-01')).json());
    expect((await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, 'owner', org, { version: draft.version }, 'ob-rules-02')).status).toBe(200);
    expect((await send('PUT', '/v1/payments/account', 'owner', org, { accountRef: 'acct_test_enabled' }, 'ob-acct-001')).status).toBe(200);
    // A day three weeks out, and the tech on shift 8:00–16:00 local: four two-hour windows.
    day = localDay(Date.now() + 21 * 86_400_000, zone);
    grid = windowGrid(day, 1, 120, zone).slice(4, 8);
    const shift = await send('POST', '/v1/shifts', 'owner', org, { userId: ids.tech, start: win(0).start, end: win(3).end }, 'ob-shift-01');
    expect(shift.status).toBe(201);
  });

  it('lets the owner set up the page and the tires it sells', async () => {
    const settings = { slug, enabled: true, windowMinutes: 120, leadMinutes: 240, horizonDays: 30, jobsPerWindow: 1, holdMinutes: 15 };
    expect((await send('PUT', '/v1/booking-page', 'tech', org, settings, 'ob-page-000')).status).toBe(403);
    const page = BookingPage.parse(await (await send('PUT', '/v1/booking-page', 'owner', org, settings, 'ob-page-001')).json());
    expect(page).toMatchObject({ slug, enabled: true, version: 1 });
    expect(await codeOf(await send('PUT', '/v1/booking-page', 'owner', org, settings, 'ob-page-002'))).toBe('booking.page_version_required');
    expect(await codeOf(await send('PUT', '/v1/booking-page', 'owner', ids.solo, settings, 'ob-page-003'))).toBe('booking.page_slug_taken');
    expect((await send('PUT', '/v1/booking-page', 'owner', ids.solo, { ...settings, slug: 'admin' }, 'ob-page-004')).status).toBe(422);

    offer = TireOffer.parse(await (await send('POST', '/v1/tire-offers', 'owner', org, { brand: 'Michelin', model: 'Defender2', size: 'P225/65R17', season: 'all_season', unitPriceCents: 16000 }, 'ob-offer-01')).json());
    expect(offer).toMatchObject({ size: '225/65R17', currency: 'USD', active: true });
    const retired = TireOffer.parse(await (await send('POST', '/v1/tire-offers', 'owner', org, { brand: 'Old', model: 'Stock', size: '225/65R17', season: 'winter', unitPriceCents: 9000 }, 'ob-offer-02')).json());
    expect((await send('PATCH', `/v1/tire-offers/${retired.id}`, 'owner', org, { version: retired.version, active: false }, 'ob-offer-03')).status).toBe(200);
    expect(await codeOf(await send('PATCH', `/v1/tire-offers/${retired.id}`, 'owner', org, { version: retired.version, unitPriceCents: 9500 }, 'ob-offer-04'))).toBe('tire.offer_version_conflict');
  });

  it('shows the page, priced tires and open windows to anyone, and nothing for an unknown address', async () => {
    expect(BookingSite.parse(await (await pub('GET', base)).json())).toMatchObject({ name: 'Echo Online Tires', accepting: true, timeZone: zone, windowMinutes: 120, website: false });
    // The booking website is behind the booking_site flag; the API flow is not.
    await owner.query("update core.feature_flags set allow_orgs = array_append(allow_orgs, $1::uuid) where key = 'booking_site'", [org]);
    expect(BookingSite.parse(await (await pub('GET', base)).json()).website).toBe(true);
    expect(await codeOf(await pub('GET', '/v1/public/booking/nobody-here'))).toBe('booking.page_not_found');

    const offers = BookingOffers.parse(await (await pub('GET', `${base}/offers?size=225/65R17&count=4`)).json());
    expect(offers.items.map((o) => o.offerId)).toEqual([offer.id]); // the retired offer is not shown
    const [priced] = offers.items;
    expect(priced?.lines.find((l) => l.kind === 'tire')).toMatchObject({ description: 'Michelin Defender2 225/65R17', quantity: 4, totalCents: 64000 });
    expect(priced?.totalCents).toBe(priced?.lines.reduce((s2, l) => s2 + l.totalCents, 0));
    total = priced?.totalCents ?? 0;

    const windows = BookingWindows.parse(await (await pub('GET', `${base}/windows?size=225/65R17&from=${day}&days=1`)).json());
    expect(windows.windows).toEqual([0, 1, 2, 3].map(win));
    const big = BookingWindows.parse(await (await pub('GET', `${base}/windows?from=${nextDay(day)}&days=1`)).json());
    expect(big.windows).toEqual([]); // nobody is on shift that day
  });

  it('holds a window, books it once the card is saved (by webhook), and never double-books the window', async () => {
    expect(await codeOf(await pub('POST', `${base}/bookings`, booking(0, { quotedTotalCents: total - 1 }), 'ob-book-000'))).toBe('booking.price_changed');
    expect(await codeOf(await pub('POST', `${base}/bookings`, booking(0, { vehicle: { ...vehicle, tireSize: '235/55R18' } }), 'ob-book-001'))).toBe('booking.size_mismatch');
    const offGrid = { start: new Date((grid[0]?.start ?? 0) + 1_800_000).toISOString(), end: new Date((grid[0]?.end ?? 0) + 1_800_000).toISOString() };
    expect(await codeOf(await pub('POST', `${base}/bookings`, booking(0, { window: offGrid }), 'ob-book-002'))).toBe('booking.window_not_offered');
    expect((await pub('POST', `${base}/bookings`, booking(0))).status).toBe(400); // no Idempotency-Key

    const res = await pub('POST', `${base}/bookings`, booking(0), 'ob-book-003');
    expect(res.status).toBe(201);
    const created = CreatedOnlineBooking.parse(await res.json());
    expect(created).toMatchObject({ status: 'awaiting_card', totalCents: total, window: win(0) });
    expect(created.cardSetup?.clientSecret).toMatch(/^test_seti_/);
    const again = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, booking(0), 'ob-book-003')).json());
    expect([again.id, again.cardSetup?.clientSecret]).toEqual([created.id, created.cardSetup?.clientSecret]);
    expect(await codeOf(await pub('POST', `${base}/bookings`, booking(1), 'ob-book-003'))).toBe('request.idempotency_key_reused');

    // The held window is gone for everyone else.
    expect(BookingWindows.parse(await (await pub('GET', `${base}/windows?from=${day}&days=1`)).json()).windows).toEqual([1, 2, 3].map(win));
    expect(await codeOf(await pub('POST', `${base}/bookings`, booking(0, { contact: { ...contact, phone: '+16175550100' } }), 'ob-book-004'))).toBe('booking.window_unavailable');
    expect(await codeOf(await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'ob-conf-001'))).toBe('booking.card_incomplete');

    const hook = payments.completeSetup(await setupRefOf(created.id), 'succeeded', clock.now);
    const delivered = await app.request('/webhooks/payments', { method: 'POST', headers: { 'content-type': 'application/json', ...hook.headers }, body: hook.rawBody });
    expect([delivered.status, ((await delivered.json()) as { result: string }).result]).toEqual([200, 'applied']);

    const status = OnlineBooking.parse(await (await pub('GET', `${base}/bookings/${created.id}`)).json());
    expect(status).toMatchObject({ status: 'confirmed', failureCode: null });
    expect(OnlineBooking.parse(await (await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'ob-conf-002')).json()).status).toBe('confirmed');

    const row = (await owner.query('select details, customer_id, job_id from booking.online_bookings where id = $1', [created.id])).rows[0];
    expect(row?.details).toBeNull(); // the contact details now live only in the customer record
    const job = Job.parse(await (await send('GET', `/v1/jobs/${row?.job_id}`, 'owner', org)).json());
    expect(job).toMatchObject({ status: 'booked', totalCents: total, window: win(0) });
    const customer = CustomerDetail.parse(await (await send('GET', `/v1/customers/${row?.customer_id}`, 'owner', org)).json());
    expect([customer.phone, customer.vehicles[0]?.frontTireSize, customer.locations[0]?.siteNotes]).toEqual([contact.phone, '225/65R17', 'Driveway']);
    expect(await count("select count(*)::int n from money.card_setups where job_id = $1 and status = 'saved'", [row?.job_id])).toBe(1);
    expect(await count("select count(*)::int n from core.event_log where org_id = $1 and event_type in ('booking.requested', 'booking.confirmed', 'card.saved') and actor_kind = 'system'", [org])).toBe(3);
  });

  it('books from the confirm call when the webhook has not arrived, and charges the saved card after the install', async () => {
    // This customer ticks "Text me updates": the consent reaches their record when the booking is confirmed.
    const created = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, booking(1, { contact: { ...contact, phone: '+16175550111', textUpdates: true } }), 'ob-book-010')).json());
    payments.completeSetup(await setupRefOf(created.id), 'succeeded', clock.now); // the provider knows; the webhook is not delivered
    expect(OnlineBooking.parse(await (await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'ob-conf-010')).json()).status).toBe('confirmed');

    const jobId = (await owner.query<{ job_id: string }>('select job_id from booking.online_bookings where id = $1', [created.id])).rows[0]?.job_id ?? '';
    expect(await count("select count(*)::int n from booking.customers c join jobs.jobs j on j.customer_id = c.id where j.id = $1 and c.texts_ok", [jobId])).toBe(1);
    let job = Job.parse(await (await send('POST', `/v1/jobs/${jobId}/assign`, 'owner', org, { version: 2, userId: ids.tech }, 'ob-job-001')).json());
    for (const [i, to] of (['en_route', 'on_site', 'installed'] as const).entries()) {
      job = Job.parse(await (await send('POST', `/v1/jobs/${jobId}/transitions`, 'tech', org, { to, version: job.version }, `ob-job-t${i}`)).json());
    }
    const paid = CreatePaymentResponse.parse(await (await send('POST', `/v1/jobs/${jobId}/payments`, 'tech', org, undefined, 'ob-pay-001')).json());
    expect(paid.payment).toMatchObject({ status: 'pending', failureCode: null, amountCents: total });
    expect(await count('select count(*)::int n from money.payments where id = $1 and card_setup_id is not null', [paid.payment.id])).toBe(1);
    const again = CreatePaymentResponse.parse(await (await send('POST', `/v1/jobs/${jobId}/payments`, 'tech', org, undefined, 'ob-pay-002')).json());
    expect([again.payment.id, again.clientSecret]).toEqual([paid.payment.id, paid.clientSecret]);
    const ref = `test_pi_${paid.payment.id.replace(/-/g, '')}_saved`;
    const hook = payments.paymentWebhook(ref, 'succeeded', clock.now);
    expect((await app.request('/webhooks/payments', { method: 'POST', headers: { 'content-type': 'application/json', ...hook.headers }, body: hook.rawBody })).status).toBe(200);
    expect(Job.parse(await (await send('GET', `/v1/jobs/${jobId}`, 'owner', org)).json()).status).toBe('paid');
  });

  it('leaves a declined saved card open for payment on site', async () => {
    const created = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, booking(2, { contact: { ...contact, phone: '+16175550122' } }), 'ob-book-020')).json());
    payments.completeSetup(await setupRefOf(created.id), 'succeeded', clock.now);
    await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'ob-conf-020');
    const jobId = (await owner.query<{ job_id: string }>('select job_id from booking.online_bookings where id = $1', [created.id])).rows[0]?.job_id ?? '';
    // This customer did not tick "Text me updates": no texts.
    expect(await count("select count(*)::int n from booking.customers c join jobs.jobs j on j.customer_id = c.id where j.id = $1 and not c.texts_ok", [jobId])).toBe(1);
    let job = Job.parse(await (await send('POST', `/v1/jobs/${jobId}/assign`, 'owner', org, { version: 2, userId: ids.tech }, 'ob-job-020')).json());
    for (const [i, to] of (['en_route', 'on_site', 'installed'] as const).entries()) {
      job = Job.parse(await (await send('POST', `/v1/jobs/${jobId}/transitions`, 'tech', org, { to, version: job.version }, `ob-job-2${i}`)).json());
    }
    payments.setSavedCardOutcome('declined');
    const declined = CreatePaymentResponse.parse(await (await send('POST', `/v1/jobs/${jobId}/payments`, 'tech', org, undefined, 'ob-pay-020')).json());
    payments.setSavedCardOutcome('succeeded');
    expect(declined.payment).toMatchObject({ status: 'pending', failureCode: 'card_declined', savedCard: true });
    expect(declined.clientSecret).toMatch(/_secret_test$/);

    // On staging the technician finishes it with the pretend card, through the webhook's own path: a
    // decline leaves it open, a good card pays it, books the ledger and moves the job to paid.
    const finish = (outcome: string | undefined, key: string, as: 'tech' | 'owner' = 'tech') =>
      send('POST', `/v1/jobs/${jobId}/payments/test-complete`, as, org, outcome ? { outcome } : {}, key);
    expect(await codeOf(await finish('maybe', 'ob-pay-021'))).toBe('request.invalid');
    expect(Payment.parse(await (await finish('declined', 'ob-pay-022')).json())).toMatchObject({ status: 'pending', failureCode: 'card_declined' });
    expect(Job.parse(await (await send('GET', `/v1/jobs/${jobId}`, 'owner', org)).json()).status).toBe('installed');
    const done = Payment.parse(await (await finish(undefined, 'ob-pay-023')).json());
    expect(done).toMatchObject({ id: declined.payment.id, status: 'captured', failureCode: null });
    expect(Job.parse(await (await send('GET', `/v1/jobs/${jobId}`, 'owner', org)).json()).status).toBe('paid');
    expect(JobLedger.parse(await (await send('GET', `/v1/jobs/${jobId}/ledger`, 'owner', org)).json()).totals).toEqual({ debitCents: done.amountCents, creditCents: done.amountCents });
    expect(await count("select count(*)::int n from core.event_log where org_id = $1 and event_type = 'payment.captured' and aggregate_id = $2", [org, done.id])).toBe(1);
    expect(await codeOf(await finish(undefined, 'ob-pay-024'))).toBe('payment.not_pending');
    // The technician's phone reads the job's payments to show "Paid".
    expect((await (await send('GET', `/v1/jobs/${jobId}/payments`, 'tech', org)).json()) as unknown).toMatchObject({ items: [{ id: done.id, status: 'captured', savedCard: true }] });
    expect(await codeOf(await send('POST', `/v1/jobs/${jobId}/payments/test-complete`, 'owner', ids.solo, {}, 'ob-pay-025'))).toBe('job.not_found');
  });

  it('fails a booking whose hold lapsed and whose window someone else took, and forgets its card', async () => {
    const first = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, booking(3, { contact: { ...contact, phone: '+16175550133' } }), 'ob-book-030')).json());
    await owner.query("update dispatch.holds set created_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' where id = (select hold_id from booking.online_bookings where id = $1)", [first.id]);
    const second = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, booking(3, { contact: { ...contact, phone: '+16175550144' } }), 'ob-book-031')).json());
    expect(second.status).toBe('awaiting_card');
    payments.completeSetup(await setupRefOf(first.id), 'succeeded', clock.now);
    const late = OnlineBooking.parse(await (await pub('POST', `${base}/bookings/${first.id}/confirm`, undefined, 'ob-conf-030')).json());
    expect(late).toMatchObject({ status: 'failed', failureCode: 'window_taken' });
    expect((await owner.query('select details from booking.online_bookings where id = $1', [first.id])).rows[0]?.details).toBeNull();
    expect(await count("select count(*)::int n from money.card_setups s join booking.online_bookings b on b.card_setup_id = s.id where b.id = $1 and s.status = 'removed' and s.payment_method_ref is null", [first.id])).toBe(1);
    // 8–10 is booked and 14–16 held. The jobs in 10–12 and 12–14 are already done (paid, installed), so
    // their windows have room again.
    expect(BookingWindows.parse(await (await pub('GET', `${base}/windows?from=${day}&days=1`)).json()).windows).toEqual([1, 2].map(win));
  });

  it('refuses addresses outside a drawn service area, and fails a booking whose price list changed before it was confirmed', async () => {
    // A small square around downtown Boston; the booking address (42.35, -71.05) is inside it, Worcester is not.
    await owner.query(
      `insert into core.zones (org_id, name, area) values ($1, 'Downtown',
         extensions.st_geogfromtext('MULTIPOLYGON(((-71.10 42.30, -71.00 42.30, -71.00 42.40, -71.10 42.40, -71.10 42.30)))'))`,
      [org],
    );
    const far = { ...location, lat: 42.26, lng: -71.80 };
    expect(await codeOf(await pub('POST', `${base}/bookings`, booking(1, { location: far, contact: { ...contact, phone: '+16175550155' } }), 'ob-book-040'))).toBe('booking.out_of_area');

    const created = CreatedOnlineBooking.parse(await (await pub('POST', `${base}/bookings`, booking(1, { contact: { ...contact, phone: '+16175550166' } }), 'ob-book-041')).json());
    const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 3900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: [] } };
    const draft = RuleSetVersion.parse(await (await send('POST', '/v1/service-studio/rule-sets', 'owner', org, { rules }, 'ob-rules-03')).json());
    expect((await send('POST', `/v1/service-studio/rule-sets/${draft.id}/publish`, 'owner', org, { version: draft.version }, 'ob-rules-04')).status).toBe(200);
    payments.completeSetup(await setupRefOf(created.id), 'succeeded', clock.now);
    const outcome = OnlineBooking.parse(await (await pub('POST', `${base}/bookings/${created.id}/confirm`, undefined, 'ob-conf-041')).json());
    expect(outcome).toMatchObject({ status: 'failed', failureCode: 'price_changed' });
    expect(await count('select count(*)::int n from jobs.jobs where org_id = $1 and total_cents <> $2', [org, total])).toBe(0);
  });

  it('finds addresses for the booking site, books at the looked-up point, and lets a staging page finish only its own test card', async () => {
    // An app with address lookup on (the shared one has none): a test geocoder around downtown Boston.
    const maps = makeTestApp({ tenancy: createPgTenancy(owner, { allowPrivilegedLogin: true }), geocoder: testGeocoder({ center: { lat: 42.35, lng: -71.05 }, radiusKm: 3 }), limits: { ipPerMinute: 10_000, userPerMinute: 10_000, bookingsPerMinute: 10_000, geocodesPerMinute: 4 } });
    const pubMaps = (method: string, path: string, body?: unknown, key?: string) =>
      maps.app.request(path, { method, headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const street = { line1: address.line1, city: address.city, region: address.region, postalCode: address.postalCode };
    const found = GeocodedAddress.parse(await (await pubMaps('GET', `${base}/geocode?${new URLSearchParams(street)}`)).json()); // lookup 1
    expect(found).toMatchObject({ precision: 'street', inServiceArea: true });
    expect(Math.abs(found.lat - 42.35)).toBeLessThan(0.03);
    expect((await pubMaps('GET', `${base}/geocode?${new URLSearchParams({ ...street, line1: '' })}`)).status).toBe(422); // refused before any lookup
    expect(await codeOf(await pubMaps('GET', `/v1/public/booking/nobody-here/geocode?${new URLSearchParams(street)}`))).toBe('booking.page_not_found'); // lookup 2
    expect(await codeOf(await pub('GET', `${base}/geocode?${new URLSearchParams(street)}`))).toBe('maps.unavailable'); // lookup off

    // A window on the next day, so this booking does not compete with the ones above.
    const next = windowGrid(nextDay(day), 1, 120, zone)[4] ?? { start: 0, end: 0 };
    const slot = { start: new Date(next.start).toISOString(), end: new Date(next.end).toISOString() };
    expect((await send('POST', '/v1/shifts', 'owner', org, { userId: ids.tech, start: slot.start, end: slot.end }, 'ob-shift-02')).status).toBe(201);
    // The price list changed in the test above: quote what the page shows now.
    const now = BookingOffers.parse(await (await pub('GET', `${base}/offers?size=225/65R17&count=4`)).json()).items[0]?.totalCents ?? 0;
    // The browser sends a point in New York for a Boston address: the booking goes where the address is.
    const elsewhere = { ...location, lat: 40.71, lng: -74.0 };
    const mineRes = await pubMaps('POST', `${base}/bookings`, booking(0, { window: slot, location: elsewhere, contact: { ...contact, phone: '+16175550177' }, quotedTotalCents: now }), 'ob-book-060');
    const mineBody: unknown = await mineRes.json();
    expect([mineRes.status, mineBody]).toMatchObject([201, {}]);
    const mine = CreatedOnlineBooking.parse(mineBody);
    expect(await codeOf(await pubMaps('POST', `${base}/bookings`, booking(0, { window: slot, contact: { ...contact, phone: '+16175550178' }, quotedTotalCents: now }), 'ob-book-061'))).toBe('booking.window_unavailable');
    const secret = mine.cardSetup?.clientSecret ?? '';

    // Someone else's booking id, or a made-up secret, finishes nothing.
    const otherBooking = (await owner.query<{ id: string }>("select id from booking.online_bookings where org_id = $1 and id <> $2 and status = 'confirmed' limit 1", [org, mine.id])).rows[0]?.id ?? '';
    expect(await codeOf(await pubMaps('POST', `${base}/bookings/${otherBooking}/test-card`, { clientSecret: secret }, 'ob-card-001'))).toBe('booking.not_found');
    expect(await codeOf(await pubMaps('POST', `${base}/bookings/${mine.id}/test-card`, { clientSecret: 'test_seti_nothing_secret_test' }, 'ob-card-002'))).toBe('booking.not_found');
    expect(await codeOf(await pubMaps('POST', `${base}/bookings/${mine.id}/confirm`, undefined, 'ob-conf-060'))).toBe('booking.card_incomplete');

    expect((await (await pubMaps('POST', `${base}/bookings/${mine.id}/test-card`, { clientSecret: secret }, 'ob-card-003')).json()) as unknown).toEqual({ saved: true });
    expect(OnlineBooking.parse(await (await pubMaps('POST', `${base}/bookings/${mine.id}/confirm`, undefined, 'ob-conf-061')).json()).status).toBe('confirmed');
    const customerId = (await owner.query<{ customer_id: string }>('select customer_id from booking.online_bookings where id = $1', [mine.id])).rows[0]?.customer_id;
    const saved = CustomerDetail.parse(await (await send('GET', `/v1/customers/${customerId}`, 'owner', org)).json()).locations[0];
    expect([saved?.lat, saved?.lng]).toEqual([found.lat, found.lng]);

    // The office adds an address by typing it: the API looks it up. Without lookup, or for an address
    // it cannot place, it refuses rather than storing a made-up point.
    const asOwner = (method: string, path: string, body: unknown, key: string, target = maps.app) => target.request(path, { method, headers: headers('owner', org, { 'idempotency-key': key }), body: JSON.stringify(body) });
    const typed = await asOwner('POST', `/v1/customers/${customerId}/locations`, { label: 'Work', address }, 'loc-typed-1');
    const typedBody = Location.parse(await typed.json());
    expect([typedBody.lat, typedBody.lng]).toEqual([found.lat, found.lng]);
    expect(await codeOf(await asOwner('POST', `/v1/customers/${customerId}/locations`, { address }, 'loc-typed-2', app))).toBe('maps.unavailable');
    expect(await codeOf(await asOwner('POST', `/v1/customers/${customerId}/locations`, { address: { ...address, line1: ' ' } }, 'loc-typed-3'))).toBe('request.invalid');
    expect((await asOwner('POST', `/v1/customers/${customerId}/locations`, { address, lat: 42.36 }, 'loc-typed-4')).status).toBe(422); // a point needs both halves

    // Address lookups are limited per visitor: 4 a minute here, two used above. (A booking's own lookup is
    // covered by the booking limit instead.)
    for (let n = 0; n < 2; n += 1) expect((await pubMaps('GET', `${base}/geocode?${new URLSearchParams(street)}`)).status).toBe(200);
    expect(await codeOf(await pubMaps('GET', `${base}/geocode?${new URLSearchParams(street)}`))).toBe('booking.too_many');
  });

  it('keeps another organization out of the bookings, and a disabled page answers like a missing one', async () => {
    expect((await send('GET', '/v1/booking-page', 'owner', ids.solo)).status).toBe(404);
    const page = BookingPage.parse(await (await send('GET', '/v1/booking-page', 'owner', org)).json());
    expect((await send('PUT', '/v1/booking-page', 'owner', org, { ...page, enabled: false }, 'ob-page-010')).status).toBe(200);
    expect(await codeOf(await pub('GET', base))).toBe('booking.page_not_found');
  });
});

describe('company sign-up, members and invitations', () => {
  let orgId = '';
  const me = async (who: Who) => (await (await app.request('/v1/me', { headers: headers(who) })).json()) as { organizations: Array<{ id: string; roles: string[] }> };
  const user = (method: string, path: string, who: Who, body?: unknown, key?: string) =>
    app.request(path, { method, headers: headers(who, undefined, key ? { 'idempotency-key': key } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it('lets a signed-in person create a working company in one call, safely retried', async () => {
    const body = { name: "Sam's Mobile Tires", kind: 'solo_operator', timeZone: 'America/Chicago' };
    expect((await user('POST', '/v1/organizations', 'stranger', body)).status).toBe(400); // no Idempotency-Key
    expect(await codeOf(await user('POST', '/v1/organizations', 'stranger', { ...body, timeZone: 'Mars/Olympus_Mons' }, 'signup-0000'))).toBe('organization.bad_time_zone');
    const created = await user('POST', '/v1/organizations', 'stranger', body, 'signup-0001');
    expect(created.status).toBe(201);
    const org = MyOrganization.parse(await created.json());
    expect(org).toMatchObject({ name: "Sam's Mobile Tires", kind: 'solo_operator', roles: ['owner'], planKey: 'solo', timeZone: 'America/Chicago', currency: 'USD' });
    orgId = org.id;
    expect(MyOrganization.parse(await (await user('POST', '/v1/organizations', 'stranger', body, 'signup-0001')).json()).id).toBe(orgId);
    expect((await me('stranger')).organizations.map((o) => o.id)).toEqual([orgId]);

    // The new owner can work in it straight away.
    expect(Organization.parse(await (await send('GET', '/v1/organization', 'stranger', orgId)).json())).toMatchObject({ id: orgId, planKey: 'solo', version: 1 });
    const renamed = Organization.parse(await (await send('PATCH', '/v1/organization', 'stranger', orgId, { version: 1, name: "Sam's Tires" }, 'org-upd-001')).json());
    expect(renamed).toMatchObject({ name: "Sam's Tires", version: 2 });
    expect(await codeOf(await send('PATCH', '/v1/organization', 'stranger', orgId, { version: 1, name: 'Stale' }, 'org-upd-002'))).toBe('organization.version_conflict');
    expect((await send('POST', '/v1/customers', 'stranger', orgId, { name: 'First Customer' }, 'org-cust-01')).status).toBe(201);
    const ev = await owner.query("select actor_kind, actor_user_id, payload from core.event_log where org_id = $1 and event_type = 'organization.created'", [orgId]);
    expect(ev.rows[0]).toMatchObject({ actor_kind: 'user', actor_user_id: ids.stranger, payload: { orgId, kind: 'solo_operator', planKey: 'solo' } });
  });

  it('invites by email within the plan’s seats, and only the verified owner of the address can answer', async () => {
    const roles = (await (await send('GET', '/v1/roles', 'stranger', orgId)).json()) as { items: Array<{ key: string; standard: boolean }> };
    expect(roles.items.map((r) => r.key)).toEqual(expect.arrayContaining(['owner', 'manager', 'technician']));

    const first = Invitation.parse(await (await send('POST', '/v1/invitations', 'stranger', orgId, { email: 'Nobody@Else.test', roleKeys: ['technician'] }, 'inv-0000001')).json());
    expect(first).toMatchObject({ email: 'nobody@else.test', status: 'pending', expired: false });
    expect(await codeOf(await send('POST', '/v1/invitations', 'stranger', orgId, { email: 'nobody@else.test', roleKeys: ['manager'] }, 'inv-0000002'))).toBe('invitation.already_invited');
    expect(await codeOf(await send('POST', '/v1/invitations', 'stranger', orgId, { email: 'ola@alpha.test', roleKeys: ['manager'] }, 'inv-0000003'))).toBe('member.seat_limit'); // solo: two seats
    expect(Invitation.parse(await (await send('POST', `/v1/invitations/${first.id}/revoke`, 'stranger', orgId, undefined, 'inv-0000004')).json()).status).toBe('revoked');
    expect(await codeOf(await send('POST', '/v1/invitations', 'stranger', orgId, { email: 'ola@alpha.test', roleKeys: ['ghost_role'] }, 'inv-0000005'))).toBe('member.unknown_role');
    const invite = Invitation.parse(await (await send('POST', '/v1/invitations', 'stranger', orgId, { email: 'ola@alpha.test', roleKeys: ['manager'] }, 'inv-0000006')).json());
    expect(await count("select count(*)::int n from core.event_log where org_id = $1 and event_type = 'member.invited' and payload::text like '%alpha.test%'", [orgId])).toBe(0);

    // The tech's email is unverified: no invitations show, and none can be answered.
    expect(MyInvitations.parse(await (await user('GET', '/v1/me/invitations', 'tech')).json())).toEqual({ emailVerified: false, items: [] });
    expect(await codeOf(await user('POST', `/v1/me/invitations/${invite.id}/accept`, 'tech', undefined, 'acc-000001'))).toBe('invitation.not_found');
    const mine = MyInvitations.parse(await (await user('GET', '/v1/me/invitations', 'owner')).json());
    expect(mine.items).toEqual([{ id: invite.id, organization: { id: orgId, name: "Sam's Tires" }, roleKeys: ['manager'], expiresAt: invite.expiresAt }]);

    const joined = MyOrganization.parse(await (await user('POST', `/v1/me/invitations/${invite.id}/accept`, 'owner', undefined, 'acc-000002')).json());
    expect(joined).toMatchObject({ id: orgId, roles: ['manager'] });
    expect(MyOrganization.parse(await (await user('POST', `/v1/me/invitations/${invite.id}/accept`, 'owner', undefined, 'acc-000003')).json()).id).toBe(orgId);
    expect((await me('owner')).organizations.map((o) => o.id)).toContain(orgId);
    const members = (await (await send('GET', '/v1/members', 'stranger', orgId)).json()) as { items: Member[] };
    expect(members.items.map((m) => [m.userId, m.roleKeys, m.status]).sort()).toEqual([[ids.owner, ['manager'], 'active'], [ids.stranger, ['owner'], 'active']].sort());
  });

  it('never lets anyone grant more than they hold, and always keeps an owner', async () => {
    const list = async () => ((await (await send('GET', '/v1/members', 'stranger', orgId)).json()) as { items: Member[] }).items;
    const find = async (u: string) => (await list()).find((m) => m.userId === u) as Member;
    let manager = await find(ids.owner);
    let boss = await find(ids.stranger);
    // The manager cannot make themselves an owner, or touch the owner.
    expect(await codeOf(await send('PATCH', `/v1/members/${ids.owner}`, 'owner', orgId, { version: manager.version, roleKeys: ['owner'] }, 'mem-000001'))).toBe('member.beyond_your_roles');
    expect(await codeOf(await send('PATCH', `/v1/members/${ids.stranger}`, 'owner', orgId, { version: boss.version, status: 'suspended' }, 'mem-000002'))).toBe('member.beyond_your_roles');
    // The owner cannot suspend themselves, or step down while they are the only owner.
    expect(await codeOf(await send('PATCH', `/v1/members/${ids.stranger}`, 'stranger', orgId, { version: boss.version, status: 'suspended' }, 'mem-000003'))).toBe('member.own_status');
    expect(await codeOf(await send('PATCH', `/v1/members/${ids.stranger}`, 'stranger', orgId, { version: boss.version, roleKeys: ['manager'] }, 'mem-000004'))).toBe('member.last_owner');
    await expect(owner.query("update core.memberships set status = 'suspended' where org_id = $1 and user_id = $2", [orgId, ids.stranger])).rejects.toThrow(/at least one active owner/);
    // Make the manager an owner; then the first owner may step down.
    manager = Member.parse(await (await send('PATCH', `/v1/members/${ids.owner}`, 'stranger', orgId, { version: manager.version, roleKeys: ['owner'] }, 'mem-000005')).json());
    expect(manager.roleKeys).toEqual(['owner']);
    boss = Member.parse(await (await send('PATCH', `/v1/members/${ids.stranger}`, 'stranger', orgId, { version: boss.version, roleKeys: ['manager'] }, 'mem-000006')).json());
    expect(boss.roleKeys).toEqual(['manager']);
    expect(await codeOf(await send('PATCH', `/v1/members/${ids.stranger}`, 'stranger', orgId, { version: 1, roleKeys: ['technician'] }, 'mem-000007'))).toBe('member.version_conflict');
    expect((await send('GET', '/v1/organization', 'stranger', orgId)).status).toBe(403); // org.manage is an owner's
    expect(await count("select count(*)::int n from core.event_log where org_id = $1 and event_type = 'member.updated'", [orgId])).toBe(2);
  });

  it('declines, keeps other people’s invitations private, and keeps organizations apart', async () => {
    const toSam = Invitation.parse(await (await send('POST', '/v1/invitations', 'owner', ids.fleet, { email: 'sam@stranger.test', roleKeys: ['dispatcher'] }, 'inv-0000101')).json());
    expect(await codeOf(await user('POST', `/v1/me/invitations/${toSam.id}/accept`, 'owner', undefined, 'acc-000101'))).toBe('invitation.not_found');
    expect((await user('POST', `/v1/me/invitations/${toSam.id}/decline`, 'stranger', undefined, 'dec-000101')).status).toBe(200);
    expect(await codeOf(await user('POST', `/v1/me/invitations/${toSam.id}/accept`, 'stranger', undefined, 'acc-000102'))).toBe('invitation.not_found');
    expect((await (await send('GET', '/v1/invitations', 'owner', ids.fleet)).json() as { items: Invitation[] }).items.find((i) => i.id === toSam.id)?.status).toBe('declined');
    // The fleet's tech is not in Sam's company, and Sam's invitations are not the fleet's to see.
    expect((await send('GET', '/v1/members', 'tech', orgId)).status).toBe(403);
    expect(((await (await send('GET', '/v1/invitations', 'owner', ids.fleet)).json()) as { items: Invitation[] }).items.some((i) => i.email === 'nobody@else.test')).toBe(false);
  });
});

describe('supply through the API', () => {
  it('sets up an account and hub, orders a booked job’s tires, confirms, receives by barcode, and shows the stock', async () => {
    const productId = '0190a000-0000-7000-8000-00000000b001';
    const upc = '012345678905';
    await owner.query("insert into catalog.tire_products (id, brand, model, size, identifiers) values ($1, 'Bridgestone', 'Turanza', '215/55R17', $2::jsonb) on conflict do nothing", [productId, JSON.stringify({ upc })]);
    expect(await codeOf(await send('POST', '/v1/distributor-accounts', 'owner', ids.fleet, { distributorKey: 'acme', name: 'Acme', accountRef: 'A-1' }, 'sup-acct-00'))).toBe('supply.unknown_distributor');
    expect((await send('POST', '/v1/distributor-accounts', 'tech', ids.fleet, { distributorKey: 'manual', name: 'Local', accountRef: 'L-1' }, 'sup-acct-01')).status).toBe(403);
    const acct = DistributorAccount.parse(await (await send('POST', '/v1/distributor-accounts', 'owner', ids.fleet, { distributorKey: 'manual', name: 'Local Wholesale', accountRef: 'L-1', settings: { autoOrder: false, confirmLeadHours: 24, receiveLeadHours: 3 } }, 'sup-acct-02')).json());
    expect(acct).toMatchObject({ distributorKey: 'manual', isDefault: true, settings: { autoOrder: false } });
    const hub = StockLocation.parse(await (await send('POST', '/v1/stock-locations', 'owner', ids.fleet, { kind: 'hub', name: 'Boston Hub', isDefaultHub: true }, 'sup-loc-001')).json());

    const c = Customer.parse(await (await send('POST', '/v1/customers', 'owner', ids.fleet, { name: 'Supply Api Customer' }, 'sup-cust-01')).json());
    const v = Vehicle.parse(await (await send('POST', `/v1/customers/${c.id}/vehicles`, 'owner', ids.fleet, { make: 'Honda', model: 'Civic', frontTireSize: '215/55R17' }, 'sup-veh-001')).json());
    const l = Location.parse(await (await send('POST', `/v1/customers/${c.id}/locations`, 'owner', ids.fleet, { address, lat: 42.35, lng: -71.05 }, 'sup-loc-002')).json());
    const q = Quote.parse(await (await send('POST', '/v1/quotes', 'owner', ids.fleet, { customerId: c.id, vehicleId: v.id, tire: { description: 'Bridgestone Turanza 215/55R17', unitPriceCents: 14000, productId }, tireCount: 2 }, 'sup-quote-1')).json());
    await send('POST', `/v1/quotes/${q.id}/accept`, 'owner', ids.fleet, { version: 1 }, 'sup-quote-2');
    const start = Date.now() + 10 * 86_400_000;
    const job = Job.parse(await (await send('POST', '/v1/jobs', 'owner', ids.fleet, { quoteId: q.id, locationId: l.id, window: { start: new Date(start).toISOString(), end: new Date(start + 7_200_000).toISOString() } }, 'sup-job-001')).json());

    const ordered = await send('POST', `/v1/jobs/${job.id}/supplier-order`, 'owner', ids.fleet, undefined, 'sup-order-01');
    expect(ordered.status).toBe(201);
    const order = SupplierOrder.parse(await ordered.json());
    expect(order).toMatchObject({ status: 'placed', deliverToLocationId: hub.id, lines: [{ productId, quantity: 2 }] });
    expect(await codeOf(await send('POST', `/v1/jobs/${job.id}/supplier-order`, 'owner', ids.fleet, undefined, 'sup-order-02'))).toBe('supply.already_ordered');
    const confirmed = SupplierOrder.parse(await (await send('POST', `/v1/supplier-orders/${order.id}/confirm`, 'owner', ids.fleet, { version: order.version, externalRef: 'LW-9001', unitCosts: [{ productId, unitCostCents: 9_900 }] }, 'sup-conf-01')).json());
    expect(confirmed).toMatchObject({ status: 'confirmed', totalCents: 19_800 });

    expect(await codeOf(await send('POST', `/v1/supplier-orders/${order.id}/receive`, 'tech', ids.fleet, { items: [{ upc: '999999999999', quantity: 1 }] }, 'sup-recv-00'))).toBe('supply.unknown_barcode');
    const received = SupplierOrder.parse(await (await send('POST', `/v1/supplier-orders/${order.id}/receive`, 'tech', ids.fleet, { items: [{ upc, quantity: 2 }] }, 'sup-recv-01')).json());
    expect(received.status).toBe('received');
    expect(Job.parse(await (await send('GET', `/v1/jobs/${job.id}`, 'owner', ids.fleet)).json()).status).toBe('tires_received');
    const stock = OnHand.parse(await (await send('GET', `/v1/stock/on-hand?locationId=${hub.id}`, 'tech', ids.fleet)).json());
    expect(stock.items).toEqual([{ locationId: hub.id, productId, description: 'Bridgestone Turanza 215/55R17', quantity: 2 }]);
    expect((await send('GET', '/v1/supplier-orders', 'owner', ids.solo)).status).toBe(200);
    expect(((await (await send('GET', '/v1/supplier-orders', 'owner', ids.solo)).json()) as { items: unknown[] }).items).toEqual([]);
  });

  it('lists and resolves job exceptions', async () => {
    const { rows } = await owner.query<{ id: string }>("select id from jobs.jobs where org_id = $1 order by created_at limit 1", [ids.fleet]);
    await owner.query("insert into jobs.exceptions (org_id, job_id, code, details) values ($1, $2, 'tires_late', '{\"stage\":\"receive\"}')", [ids.fleet, rows[0]?.id]);
    const open = ((await (await send('GET', `/v1/exceptions?jobId=${rows[0]?.id}`, 'tech', ids.fleet)).json()) as { items: JobException[] }).items;
    expect(open.map((e) => e.code)).toEqual(['tires_late']);
    expect((await send('POST', `/v1/exceptions/${open[0]?.id}/resolve`, 'tech', ids.fleet, { version: 1 }, 'exc-res-001')).status).toBe(403);
    const resolved = JobException.parse(await (await send('POST', `/v1/exceptions/${open[0]?.id}/resolve`, 'owner', ids.fleet, { version: 1, outcome: 'dismissed' }, 'exc-res-002')).json());
    expect(resolved.status).toBe('dismissed');
    expect(await codeOf(await send('POST', `/v1/exceptions/${open[0]?.id}/resolve`, 'owner', ids.fleet, { version: 2 }, 'exc-res-003'))).toBe('exception.not_open');
  });
});

describe('dispatch board through the API', () => {
  it('reads and changes planning settings, builds a day’s routes, and shows the board to dispatch only', async () => {
    const settings = DispatchSettings.parse(await (await send('GET', '/v1/dispatch/settings', 'owner', ids.solo)).json());
    expect(settings).toMatchObject({ autoPlan: true, planAt: '18:00', version: 0 });
    const changed = DispatchSettings.parse(await (await send('PUT', '/v1/dispatch/settings', 'owner', ids.solo, { ...settings, version: undefined, planAt: '17:30', serviceMinutesBase: 30 }, 'dsp-set-001')).json());
    expect(changed).toMatchObject({ planAt: '17:30', serviceMinutesBase: 30, version: 1 });
    expect(await codeOf(await send('PUT', '/v1/dispatch/settings', 'owner', ids.solo, { ...changed, version: 7 }, 'dsp-set-002'))).toBe('dispatch.settings_version_conflict');
    expect((await send('PUT', '/v1/dispatch/settings', 'owner', ids.solo, { ...changed, planAt: '25:00' }, 'dsp-set-003')).status).toBe(422);

    const date = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
    const built = await send('POST', '/v1/dispatch/plans', 'owner', ids.fleet, { date }, 'dsp-plan-001');
    expect(built.status).toBe(201);
    const board = Board.parse(await built.json());
    expect(board).toMatchObject({ date, timeZone: 'America/New_York', plan: { number: 1, trigger: 'manual' } });
    const again = Board.parse(await (await send('GET', `/v1/dispatch/board?date=${date}`, 'owner', ids.fleet)).json());
    expect(again.plan?.id).toBe(board.plan?.id);
    expect((await send('GET', `/v1/dispatch/board?date=${date}`, 'tech', ids.fleet)).status).toBe(403);
    expect((await send('POST', '/v1/dispatch/plans', 'tech', ids.fleet, { date }, 'dsp-plan-002')).status).toBe(403);
    expect((await send('GET', '/v1/dispatch/board?date=tomorrow', 'owner', ids.fleet)).status).toBe(422);
  });
});
