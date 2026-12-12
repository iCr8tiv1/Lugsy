import { describe, expect, it } from 'vitest';
import { createTestDistributor, distributorsFrom, manualDistributor } from '../src/index';

const order = { orderId: '0190a000-0000-7000-8000-00000000abcd', idempotencyKey: 'lugsy-job-j1-1', accountRef: 'D-1', lines: [{ productId: 'p1', mpn: 'M1', upc: null, quantity: 4 }], deliverTo: { locationId: 'l1', name: 'Hub' } };

describe('distributors', () => {
  it('leaves manual orders for staff to place, confirm and cancel', async () => {
    expect(await manualDistributor.placeOrder(order)).toEqual({ status: 'placed', externalRef: null });
    expect(await manualDistributor.cancelOrder({ orderId: order.orderId, externalRef: null, accountRef: 'D-1' })).toBe('staff_must_cancel');
  });

  it('confirms test orders at once with costs, or stays silent when told to', async () => {
    const t = createTestDistributor({ nowMs: () => Date.parse('2027-01-01T00:00:00Z'), promiseHours: 10 });
    expect(await t.distributor.placeOrder(order)).toEqual({ status: 'confirmed', externalRef: 'TEST-0000ABCD', promisedAt: '2027-01-01T10:00:00.000Z', unitCosts: { p1: 9500 } });
    expect(t.orders()).toHaveLength(1);
    expect((await t.distributor.placeOrder(order)).status).toBe('confirmed'); // same key: the first answer, not a second order
    expect(t.orders()).toHaveLength(1);
    t.setMode('silent');
    expect((await t.distributor.placeOrder({ ...order, idempotencyKey: 'lugsy-job-j1-2' })).status).toBe('placed');
  });

  it('never offers the test distributor in production', () => {
    expect(Object.keys(distributorsFrom({ NODE_ENV: 'production' }))).toEqual(['manual']);
    expect(Object.keys(distributorsFrom({ NODE_ENV: 'development' })).sort()).toEqual(['manual', 'test']);
  });
});
