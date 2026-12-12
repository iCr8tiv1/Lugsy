import { describe, expect, it } from 'vitest';
import { priceJob } from '@lugsy/quote-engine';
import { describeLine } from '../src/public';

describe('line descriptions', () => {
  it('describes every line the engine produces, using the tire’s own name for the tire line', () => {
    const q = priceJob({ tirePriceCents: 10000, tireCount: 2 }, {
      ruleVersionId: 'v', currency: 'USD', installCentsPerTire: 1, valveCentsPerTire: 1, disposalCentsPerTire: 1, mobileFeeCents: 1, taxBasisPoints: 0,
    });
    const described = q.lines.map((l) => describeLine(l, 'Michelin Defender2 225/65R17'));
    expect(described).toEqual(['Michelin Defender2 225/65R17', 'Mounting and balancing', 'New valve stem', 'Old tire disposal', 'Mobile service fee', 'Sales tax']);
  });
});
