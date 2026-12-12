import { describe, expect, it } from 'vitest';
import { PreviewRuleSetResponse } from '@lugsy/contracts';
import { previewRuleSet } from '../src/public';

describe('previewRuleSet', () => {
  it('prices samples with the engine and matches the response contract', () => {
    const out = previewRuleSet(
      { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 },
      [{ label: 'Touring set of four', tirePriceCents: 14800, tireCount: 4 }],
    );
    expect(PreviewRuleSetResponse.parse(out).results[0]?.totalCents).toBe(82784);
  });
});
