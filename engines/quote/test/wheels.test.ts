import { describe, expect, it } from 'vitest';
import { catalogUnitPrice, priceJob, type RuleSet } from '../src/index';

const rules: RuleSet = {
  ruleVersionId: 'rv-sample-1',
  currency: 'USD',
  installCentsPerTire: 3000,
  valveCentsPerTire: 500,
  disposalCentsPerTire: 600,
  mobileFeeCents: 2900,
  taxBasisPoints: 700,
  wheelInstallCentsPerWheel: 1500,
};

describe('quote engine v1.1: wheels', () => {
  it('prices a package of four: tires, wheels, mount and balance, valves, wheel fitting, no disposal', () => {
    const q = priceJob({ tirePriceCents: 15000, tireCount: 4, wheel: { unitCents: 25000, count: 4 } }, rules);
    expect(q.lines.map((l) => [l.code, l.quantity, l.totalCents])).toEqual([
      ['tire', 4, 60000], ['wheel', 4, 100000], ['install', 4, 12000], ['valve', 4, 2000], ['wheel_install', 4, 6000], ['mobile', 1, 2900], ['sales_tax', 1, 11340],
    ]);
    // Tax on tires, wheels and valves: 7% of 162,000.
    expect([q.subtotalCents, q.taxCents, q.totalCents]).toEqual([182900, 11340, 194240]);
  });

  it("prices wheels on their own: the customer's tires move over, so install applies per wheel", () => {
    const q = priceJob({ tirePriceCents: 0, tireCount: 0, wheel: { unitCents: 20000, count: 4 } }, rules);
    expect(q.lines.map((l) => l.code)).toEqual(['wheel', 'install', 'valve', 'wheel_install', 'mobile', 'sales_tax']);
    expect(q.totalCents).toBe(80000 + 12000 + 2000 + 6000 + 2900 + Math.floor((82000 * 700 + 5000) / 10000));
  });

  it('refuses a package with a different number of tires and wheels, and rules that cannot price wheels', () => {
    expect(() => priceJob({ tirePriceCents: 15000, tireCount: 2, wheel: { unitCents: 25000, count: 4 } }, rules)).toThrow();
    expect(() => priceJob({ tirePriceCents: 15000, tireCount: 4, wheel: { unitCents: 25000, count: 4 } }, { ...rules, wheelInstallCentsPerWheel: undefined })).toThrow();
  });

  it('prices tires alone exactly as v1.0 did, with or without wheel rules', () => {
    const a = priceJob({ tirePriceCents: 14800, tireCount: 4 }, rules);
    const b = priceJob({ tirePriceCents: 14800, tireCount: 4 }, { ...rules, wheelInstallCentsPerWheel: undefined });
    expect(a.lines).toEqual(b.lines);
    expect(a.totalCents).toBe(82784);
  });
});

describe('catalog prices', () => {
  it('applies the markup and rounding', () => {
    expect(catalogUnitPrice(12999, 0, 'cent')).toBe(12999);
    expect(catalogUnitPrice(10000, 1500, 'cent')).toBe(11500);
    expect(catalogUnitPrice(10049, 1000, 'dollar')).toBe(11100); // 110.54 → 111
    expect(catalogUnitPrice(10000, 1000, 'ninety_nine')).toBe(11099); // 110.00 → 110.99
    expect(catalogUnitPrice(10099, 0, 'ninety_nine')).toBe(10099);
    expect(catalogUnitPrice(10000, -500, 'cent')).toBe(9500);
  });
  it('rounds half up to the cent and never goes below a cent', () => {
    expect(catalogUnitPrice(333, 1500, 'cent')).toBe(383); // 382.95
    expect(catalogUnitPrice(1, -9000, 'cent')).toBe(1);
  });
  it('refuses fractional inputs and silly markups', () => {
    expect(() => catalogUnitPrice(100.5, 0, 'cent')).toThrow();
    expect(() => catalogUnitPrice(100, 60000, 'cent')).toThrow();
  });
});
