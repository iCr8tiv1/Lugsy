import { describe, expect, it } from 'vitest';
import { ACCOUNTS, balances, captureEntries, refundEntries } from '../src/domain/ledger';

// The engine's locked case: 4 × $148 tires with install, valves, disposal, mobile fee and 7% tax = $827.84.
const lines = [
  { kind: 'tire' as const, totalCents: 59200 },
  { kind: 'service' as const, totalCents: 12000 },
  { kind: 'service' as const, totalCents: 2000 },
  { kind: 'fee' as const, totalCents: 2400 },
  { kind: 'fee' as const, totalCents: 2900 },
  { kind: 'tax' as const, totalCents: 4284 },
];

describe('ledger entries', () => {
  it('posts a capture as cash held by the provider against revenue by kind and tax owed, balanced', () => {
    const e = captureEntries(lines, 82784);
    expect(e.map((x) => [x.account, x.debitCents, x.creditCents])).toEqual([
      [ACCOUNTS.clearing, 82784, 0],
      [ACCOUNTS.revenueTires, 0, 59200],
      [ACCOUNTS.revenueService, 0, 14000],
      [ACCOUNTS.revenueFees, 0, 5300],
      [ACCOUNTS.salesTax, 0, 4284],
    ]);
    expect(balances(e)).toEqual({ debitCents: 82784, creditCents: 82784 });
  });

  it('turns a discount line into a debit and still balances', () => {
    const e = captureEntries([{ kind: 'tire', totalCents: 10000 }, { kind: 'discount', totalCents: -1500 }], 8500);
    expect(e.find((x) => x.account === ACCOUNTS.discounts)).toMatchObject({ debitCents: 1500, creditCents: 0 });
    const b = balances(e);
    expect(b.debitCents).toBe(b.creditCents);
  });

  it('refuses to post when the lines do not add up to what was captured', () => {
    expect(() => captureEntries(lines, 82785)).toThrow(/total 82784/);
    expect(() => captureEntries(lines, 0)).toThrow();
    expect(() => captureEntries(lines, 827.84)).toThrow();
  });

  it('posts a refund against the refunds account, balanced', () => {
    expect(refundEntries(5000).map((x) => [x.account, x.debitCents, x.creditCents])).toEqual([
      [ACCOUNTS.refunds, 5000, 0],
      [ACCOUNTS.clearing, 0, 5000],
    ]);
    expect(() => refundEntries(-1)).toThrow();
  });
});
