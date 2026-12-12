import { describe, expect, it } from 'vitest';
import { priceJob, type RuleSet } from '../src/index';
import cases from './regression-cases.json';

const rules: RuleSet = {
  ruleVersionId: 'rv-sample-1',
  currency: 'USD',
  installCentsPerTire: 3000,
  valveCentsPerTire: 500,
  disposalCentsPerTire: 600,
  mobileFeeCents: 2900,
  taxBasisPoints: 700,
};

describe('quote engine regression set', () => {
  for (const c of cases) {
    it(`${c.name} prices to the cent`, () => {
      const q = priceJob(c.input, rules);
      expect(q.subtotalCents).toBe(c.expected.subtotalCents);
      expect(q.taxCents).toBe(c.expected.taxCents);
      expect(q.totalCents).toBe(c.expected.totalCents);
    });
  }

  it('is deterministic', () => {
    const input = { tirePriceCents: 14800, tireCount: 4 };
    expect(priceJob(input, rules)).toEqual(priceJob(input, rules));
  });

  it('rejects fractional cents and bad counts', () => {
    expect(() => priceJob({ tirePriceCents: 148.5, tireCount: 4 }, rules)).toThrow();
    expect(() => priceJob({ tirePriceCents: 14800, tireCount: 0 }, rules)).toThrow();
  });
});
