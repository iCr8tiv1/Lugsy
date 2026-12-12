/**
 * Quotes against real Postgres: priced by the engine with the published price list, explained by the
 * version that priced them, unchanged by later prices, and decided once.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addVehicle, createCustomer, eraseCustomer } from '@lugsy/booking';
import { createDraftRuleSet, publishRuleSet } from '@lugsy/catalog';
import { createPgTenancy, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { ENGINE_VERSION } from '@lugsy/quote-engine';
import { createQuote, decideQuote, getQuote, listQuotes } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 4 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const ids = { user: randomUUID(), org: randomUUID(), bare: randomUUID() };
const inOrg = <T>(orgId: string, fn: (tx: Tx) => Promise<T>) => tenancy.forOrg({ userId: ids.user, orgId, correlationId: randomUUID() }, (s) => fn(s.tx));
const rules = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 };

async function publish(orgId: string, r: typeof rules) {
  return inOrg(orgId, async (tx) => {
    const d = await createDraftRuleSet(tx, r);
    const p = await publishRuleSet(tx, d.id, 1);
    if (!p.ok) throw new Error('publish failed');
    return p.value;
  });
}
async function customerWithVehicle(orgId: string, name: string) {
  return inOrg(orgId, async (tx) => {
    const c = await createCustomer(tx, { name, marketingOk: false, allowDuplicate: true });
    if (!c.ok) throw new Error('customer');
    const v = await addVehicle(tx, c.customer.id, { year: 2020, make: 'Toyota', model: 'Camry', frontTireSize: '215/55R17' });
    return { customerId: c.customer.id, vehicleId: v?.id ?? '' };
  });
}
const touring = (customerId: string, vehicleId?: string) => ({
  customerId,
  ...(vehicleId ? { vehicleId } : {}),
  tire: { description: 'Michelin Defender2 215/55R17', unitPriceCents: 14800 },
  tireCount: 4,
});
const ok = <T>(r: { ok: true; quote: T } | { ok: false }) => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.quote;
};

let priceList1: Awaited<ReturnType<typeof publish>>;
beforeAll(async () => {
  await seedFixture(owner, {
    users: [{ id: ids.user, displayName: 'Quote Quinn' }],
    organizations: [
      { id: ids.org, name: 'Quote Co', kind: 'fleet_operator', planKey: 'fleet' },
      { id: ids.bare, name: 'No Prices Yet', kind: 'solo_operator', planKey: 'solo' },
    ],
    memberships: [ids.org, ids.bare].map((orgId) => ({ orgId, userId: ids.user, roleKeys: ['owner'] })),
  });
  priceList1 = await publish(ids.org, rules);
});

describe('creating quotes', () => {
  it('prices with the engine and the published price list, line by line, and says what priced it', async () => {
    const { customerId, vehicleId } = await customerWithVehicle(ids.org, 'Quoted Quincy');
    const q = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId, vehicleId))));
    expect(q.totalCents).toBe(82784); // the engine's locked regression case
    expect([q.subtotalCents, q.taxCents]).toEqual([q.totalCents - q.taxCents, q.taxCents]);
    expect(q.lines.map((l) => [l.code, l.description, l.quantity, l.unitCents, l.totalCents])).toEqual([
      ['tire', 'Michelin Defender2 215/55R17', 4, 14800, 59200],
      ['install', 'Mounting and balancing', 4, 3000, 12000],
      ['valve', 'New valve stem', 4, 500, 2000],
      ['disposal', 'Old tire disposal', 4, 600, 2400],
      ['mobile', 'Mobile service fee', 1, 2900, 2900],
      ['sales_tax', 'Sales tax', 1, q.taxCents, q.taxCents],
    ]);
    expect(q.pricedWith).toEqual({ ruleSetId: priceList1.id, ruleSetNumber: priceList1.number, engineVersion: ENGINE_VERSION });
    expect(q).toMatchObject({ status: 'open', customerId, vehicleId, currency: 'USD', version: 1 });
    const days = (Date.parse(q.expiresAt) - Date.parse(q.createdAt)) / 86_400_000;
    expect(days).toBeCloseTo(14, 3);

    const event = (await owner.query("select payload from core.event_log where aggregate_id = $1 and event_type = 'quote.created'", [q.id])).rows[0];
    expect(event?.payload).toEqual({ quoteId: q.id, customerId, vehicleId, ruleSetId: priceList1.id, engineVersion: ENGINE_VERSION, currency: 'USD', totalCents: 82784, tireCount: 4 });
  });

  it('keeps old quotes as they were when new prices are published', async () => {
    const { customerId } = await customerWithVehicle(ids.org, 'Price Change Pia');
    const before = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId))));
    const priceList2 = await publish(ids.org, { ...rules, installCentsPerTire: 4000 });
    const after = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId))));
    expect(after.totalCents).toBe(before.totalCents + 4 * 1000);
    expect(after.pricedWith.ruleSetNumber).toBe(priceList2.number);
    const reread = await inOrg(ids.org, (tx) => getQuote(tx, before.id));
    expect(reread).toEqual(before);
    expect(reread?.pricedWith.ruleSetNumber).toBe(priceList1.number);
  });

  it('refuses without a published price list, an unknown vehicle or tire, or an erased customer', async () => {
    const bare = await customerWithVehicle(ids.bare, 'Bare Bo');
    expect(await inOrg(ids.bare, (tx) => createQuote(tx, touring(bare.customerId)))).toEqual({ ok: false, reason: 'no_published_price_list' });

    const a = await customerWithVehicle(ids.org, 'Owner Of Car');
    const b = await customerWithVehicle(ids.org, 'Someone Else');
    expect(await inOrg(ids.org, (tx) => createQuote(tx, touring(b.customerId, a.vehicleId)))).toEqual({ ok: false, reason: 'vehicle_not_found' });
    expect(await inOrg(ids.org, (tx) => createQuote(tx, { ...touring(a.customerId), tire: { ...touring(a.customerId).tire, productId: randomUUID() } }))).toEqual({ ok: false, reason: 'tire_not_found' });
    await inOrg(ids.org, (tx) => eraseCustomer(tx, b.customerId));
    expect(await inOrg(ids.org, (tx) => createQuote(tx, touring(b.customerId)))).toEqual({ ok: false, reason: 'customer_not_found' });
    expect(await inOrg(ids.org, (tx) => createQuote(tx, touring(randomUUID())))).toEqual({ ok: false, reason: 'customer_not_found' });
  });
});

describe('deciding quotes', () => {
  it('accepts an open quote once, with its version', async () => {
    const { customerId } = await customerWithVehicle(ids.org, 'Accepting Al');
    const q = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId))));
    const accepted = await inOrg(ids.org, (tx) => decideQuote(tx, q.id, 1, 'accepted'));
    expect(accepted.ok && accepted.quote).toMatchObject({ status: 'accepted', version: 2 });
    expect(await inOrg(ids.org, (tx) => decideQuote(tx, q.id, 2, 'void'))).toEqual({ ok: false, reason: 'not_open', status: 'accepted' });
    expect((await owner.query("select event_type from core.event_log where aggregate_id = $1 order by id", [q.id])).rows.map((r) => r.event_type)).toEqual(['quote.created', 'quote.accepted']);
  });

  it('refuses a stale version, and reads an expired quote as expired and unacceptable', async () => {
    const { customerId } = await customerWithVehicle(ids.org, 'Late Lee');
    const q = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId))));
    expect(await inOrg(ids.org, (tx) => decideQuote(tx, q.id, 7, 'accepted'))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 1 });
    await owner.query("update quote.quotes set expires_at = now() - interval '1 minute' where id = $1", [q.id]);
    expect((await inOrg(ids.org, (tx) => getQuote(tx, q.id)))?.status).toBe('expired');
    expect(await inOrg(ids.org, (tx) => decideQuote(tx, q.id, 1, 'accepted'))).toEqual({ ok: false, reason: 'not_open', status: 'expired' });
  });

  it('voids an open quote', async () => {
    const { customerId } = await customerWithVehicle(ids.org, 'Void Val');
    const q = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId))));
    const voided = await inOrg(ids.org, (tx) => decideQuote(tx, q.id, 1, 'void'));
    expect(voided.ok && voided.quote.status).toBe('void');
  });
});

describe('reading quotes', () => {
  it('lists a customer’s quotes newest first with a cursor', async () => {
    const { customerId } = await customerWithVehicle(ids.org, 'Many Quotes Mo');
    const made = [];
    for (let i = 0; i < 3; i++) made.push(ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId)))).id);
    const p1 = await inOrg(ids.org, (tx) => listQuotes(tx, { customerId, limit: 2 }));
    expect(p1.items.map((q) => q.id)).toEqual([made[2], made[1]]);
    const p2 = await inOrg(ids.org, (tx) => listQuotes(tx, { customerId, limit: 2, cursor: p1.nextCursor ?? undefined }));
    expect(p2.items.map((q) => q.id)).toEqual([made[0]]);
  });

  it('keeps quotes inside their organization', async () => {
    const { customerId } = await customerWithVehicle(ids.org, 'Private Quote');
    const q = ok(await inOrg(ids.org, (tx) => createQuote(tx, touring(customerId))));
    expect(await inOrg(ids.bare, (tx) => getQuote(tx, q.id))).toBeNull();
    expect(await inOrg(ids.bare, (tx) => decideQuote(tx, q.id, 1, 'accepted'))).toEqual({ ok: false, reason: 'not_found' });
  });
});
