import { describe, expect, it } from 'vitest';
import { endpoints, type OperationId } from '@lugsy/contracts';
import { createDemoClient } from '../src/demo';

/*
 * The demo stands in for the API, so its answers must have the API's shapes: each one is parsed with
 * the endpoint's own response schema. A demo that drifts from the contracts fails here.
 */

const shape = (op: OperationId, value: unknown) => {
  const r = endpoints[op].response.body.safeParse(value);
  if (!r.success) throw new Error(`${op}: ${r.error.message}`);
  return r.data;
};

describe('the console demo', () => {
  const client = createDemoClient({ today: '2026-03-05', timeZone: 'America/New_York' });
  const call = async (op: OperationId, input: object = {}) => shape(op, await (client.call as (o: string, i: object) => Promise<unknown>)(op, input));

  it('answers every screen’s reads in the API’s shapes', async () => {
    for (const op of ['getMe', 'getMyAccess', 'listRoles', 'listMembers', 'listTechnicians', 'listInvitations', 'listCustomers', 'listJobs', 'listVans', 'listRuleSets'] as const) await call(op);
    await call('getBoard', { query: { date: '2026-03-05' } });
    await call('listShifts', { query: { from: '2026-03-05T00:00:00Z', to: '2026-03-06T00:00:00Z' } });

    const jobs = (await call('listJobs')) as { items: Array<{ id: string }> };
    const jobId = jobs.items[0]!.id;
    for (const op of ['getJob', 'getJobSite', 'listJobMessages', 'getJobCandidates'] as const) await call(op, { params: { jobId } });

    const customers = (await call('listCustomers')) as { items: Array<{ id: string }> };
    await call('getCustomer', { params: { customerId: customers.items[0]!.id } });
  });

  it('shows suggestions in the API’s shapes, and a decision removes one', async () => {
    const open = (await call('listSuggestions', { query: { status: 'proposed', limit: 50 } })) as { items: Array<{ id: string; kind: string; version: number }> };
    expect(open.items.map((s) => s.kind)).toEqual(['late_risk', 'late_risk', 'reorder', 'reorder']);
    const [first] = open.items;
    await expect(call('decideSuggestion', { params: { suggestionId: first!.id }, body: { decision: 'accept', version: first!.version + 1 } })).rejects.toMatchObject({ status: 409 });
    await call('decideSuggestion', { params: { suggestionId: first!.id }, body: { decision: 'reject', version: first!.version, reason: 'Not actually late' } });
    const after = (await call('listSuggestions', { query: { status: 'proposed', limit: 50 } })) as { items: unknown[] };
    expect(after.items).toHaveLength(3);
    await call('refreshSuggestions');
  });

  it('runs tires in the API’s shapes: record, receive, load, and resolve a problem', async () => {
    for (const op of ['listDistributorAccounts', 'listStockLocations'] as const) await call(op);
    await call('getOnHand', { query: {} });
    const orders = (await call('listSupplierOrders', { query: {} })) as { items: Array<{ id: string; status: string; version: number; jobId: string | null; lines: Array<{ productId: string; quantity: number }> }> };
    expect(orders.items.length).toBeGreaterThan(0);
    const placed = orders.items.find((o) => o.status === 'placed')!;
    const confirmed = (await call('confirmSupplierOrder', { params: { orderId: placed.id }, body: { version: placed.version, externalRef: 'ATD-1', unitCosts: [{ productId: placed.lines[0]!.productId, unitCostCents: 9900 }] } })) as { status: string; version: number };
    expect(confirmed.status).toBe('confirmed');
    const line = placed.lines[0]!;
    await expect(call('receiveSupplierOrder', { params: { orderId: placed.id }, body: { items: [{ productId: line.productId, quantity: line.quantity + 1 }] } })).rejects.toMatchObject({ code: 'supply.too_many' });
    const received = (await call('receiveSupplierOrder', { params: { orderId: placed.id }, body: { items: [{ productId: line.productId, quantity: line.quantity }] } })) as { status: string };
    expect(received.status).toBe('received');

    const locations = (await call('listStockLocations')) as { items: Array<{ id: string; kind: string; isDefaultHub: boolean }> };
    const hub = locations.items.find((l) => l.isDefaultHub)!;
    const van = locations.items.find((l) => l.kind === 'van')!;
    const load = (await call('loadStock', { body: { fromLocationId: hub.id, toLocationId: van.id, items: [{ productId: line.productId, quantity: 2 }] } })) as { units: number };
    expect(load.units).toBe(2);

    const open = (await call('listExceptions', { query: { status: 'open' } })) as { items: Array<{ id: string; version: number }> };
    if (open.items[0]) await call('resolveException', { params: { exceptionId: open.items[0].id }, body: { version: open.items[0].version, outcome: 'resolved' } });
  });

  it('answers settings and tires for sale in the API’s shapes', async () => {
    for (const op of ['getOrganization', 'getDispatchSettings', 'getPaymentAccount'] as const) await call(op);
    await expect(call('getBookingPage')).rejects.toMatchObject({ status: 404 });
    const page = (await call('setBookingPage', { body: { slug: 'bay-tire', enabled: true, windowMinutes: 120, leadMinutes: 240, horizonDays: 14, jobsPerWindow: 1, holdMinutes: 15 } })) as { version: number };
    await call('setBookingPage', { body: { slug: 'bay-tire', enabled: false, windowMinutes: 120, leadMinutes: 240, horizonDays: 14, jobsPerWindow: 1, holdMinutes: 15, version: page.version } });
    const org = (await call('getOrganization')) as { version: number };
    await call('updateOrganization', { body: { version: org.version, name: 'Bay Tire Company' } });
    const planning = (await call('getDispatchSettings')) as { version: number };
    await call('setDispatchSettings', { body: { averageSpeedKmh: 48, roadFactor: 1.35, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5, autoPlan: true, planAt: '18:00', autoAssign: true, version: planning.version } });
    await call('setPaymentAccount', { body: { accountRef: 'acct_1QOther' } });
    const offers = (await call('listTireOffers', { query: {} })) as { items: Array<{ id: string; version: number }> };
    await call('createTireOffer', { body: { brand: 'Pirelli', model: 'Scorpion', size: '235/60R18', season: 'all_season', unitPriceCents: 20500 } });
    await call('updateTireOffer', { params: { offerId: offers.items[0]!.id }, body: { version: offers.items[0]!.version, active: false } });
    await expect(call('updateTireOffer', { params: { offerId: offers.items[0]!.id }, body: { version: offers.items[0]!.version, active: true } })).rejects.toMatchObject({ status: 409 });
  });

  it('books a phone job in the API’s shapes: customer, vehicle, address, quote, job', async () => {
    const c = (await call('createCustomer', { body: { name: 'Pat Caller', phone: '+18135550199', marketingOk: false, textsOk: true, allowDuplicate: false } })) as { id: string };
    const v = (await call('addVehicle', { params: { customerId: c.id }, body: { make: 'Ford', model: 'Escape', frontTireSize: '225/65R17' } })) as { id: string };
    await expect(call('addLocation', { params: { customerId: c.id }, body: { address: { line1: '1 Elm St', city: 'Orlando', region: 'FL', postalCode: '32801', country: 'US' } } })).rejects.toMatchObject({ code: 'address.not_found' });
    const l = (await call('addLocation', { params: { customerId: c.id }, body: { address: { line1: '1 Elm St', city: 'Tampa', region: 'FL', postalCode: '33611', country: 'US' } } })) as { id: string };
    const detail = (await call('getCustomer', { params: { customerId: c.id } })) as unknown as { vehicles: unknown[]; locations: Array<{ id: string }> };
    expect([detail.vehicles.length, detail.locations.map((x) => x.id)]).toEqual([1, [l.id]]);
    const q = (await call('createQuote', { body: { customerId: c.id, vehicleId: v.id, tire: { description: 'Michelin Defender2 225/65R17', unitPriceCents: 18900 }, tireCount: 4 } })) as { id: string; version: number; totalCents: number };
    expect(q.totalCents).toBeGreaterThan(18900 * 4);
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const end = new Date(Date.now() + 86_400_000 + 7_200_000).toISOString();
    await expect(call('createJob', { body: { quoteId: q.id, locationId: l.id, window: { start, end } } })).rejects.toMatchObject({ code: 'quote.not_accepted' });
    const accepted = (await call('acceptQuote', { params: { quoteId: q.id }, body: { version: q.version } })) as { status: string };
    expect(accepted.status).toBe('accepted');
    const job = (await call('createJob', { body: { quoteId: q.id, locationId: l.id, window: { start, end } } })) as { id: string; status: string };
    expect(job.status).toBe('booked');
    await call('getJob', { params: { jobId: job.id } });
  });

  it('keeps the API’s rules on writes: versions are checked', async () => {
    const jobs = (await call('listJobs')) as { items: Array<{ id: string; version: number; status: string }> };
    const job = jobs.items.find((j) => j.status === 'assigned') ?? jobs.items[0]!;
    await expect(call('transitionJob', { params: { jobId: job.id }, body: { to: 'en_route', version: job.version + 5 } })).rejects.toMatchObject({ status: 409 });
  });

  it('takes payment, refunds and keeps a balanced ledger in the API’s shapes', async () => {
    const jobs = (await call('listJobs')) as { items: Array<{ id: string; status: string; totalCents: number }> };
    const installed = jobs.items.find((j) => j.status === 'installed')!;
    const paid = jobs.items.find((j) => j.status === 'paid')!;
    type P = { id: string; status: string; failureCode: string | null; savedCard: boolean; amountCents: number; refundedCents: number };
    const [declined] = ((await call('listJobPayments', { params: { jobId: installed.id } })) as { items: P[] }).items;
    expect(declined).toMatchObject({ status: 'pending', savedCard: true, failureCode: 'insufficient_funds' });
    expect(((await call('createJobPayment', { params: { jobId: installed.id } })) as { payment: P }).payment.id).toBe(declined!.id);
    expect(await call('completeTestPayment', { params: { jobId: installed.id }, body: { outcome: 'succeeded' } })).toMatchObject({ status: 'captured', failureCode: null });
    expect(await call('getJob', { params: { jobId: installed.id } })).toMatchObject({ status: 'paid' });

    const [p] = ((await call('listJobPayments', { params: { jobId: paid.id } })) as { items: P[] }).items;
    await expect(call('requestRefund', { params: { paymentId: p!.id }, body: { amountCents: p!.amountCents + 1, reason: 'other' } })).rejects.toMatchObject({ status: 422 });
    expect(await call('requestRefund', { params: { paymentId: p!.id }, body: { amountCents: 2500, reason: 'service_issue' } })).toMatchObject({ status: 'partially_refunded', refundedCents: 2500 });
    const ledger = (await call('getJobLedger', { params: { jobId: paid.id } })) as { totals: { debitCents: number; creditCents: number } };
    expect(ledger.totals.debitCents).toBe(ledger.totals.creditCents);
    expect(ledger.totals.debitCents).toBe(p!.amountCents + 2500);
    await expect(call('createJobPayment', { params: { jobId: paid.id } })).rejects.toMatchObject({ status: 409 });
  });
});
