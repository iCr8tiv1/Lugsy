import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EVENTS, EventEnvelope } from '../src/index';

const PERSONAL = /^(name|email|phone|vin|plate|address|line1|lat|lng|point|siteNotes|h3r9)$/i;

const keysOf = (schema: z.ZodType): string[] => {
  const js = z.toJSONSchema(schema, { unrepresentable: 'any' }) as { properties?: Record<string, unknown> };
  return Object.keys(js.properties ?? {});
};

describe('event registry', () => {
  it('names every event as module.thing_happened, the way the envelope requires', () => {
    for (const type of Object.keys(EVENTS)) expect(EventEnvelope.shape.type.safeParse(type).success).toBe(true);
  });

  it('keeps personal details out of every payload (the event log cannot be erased)', () => {
    for (const [type, def] of Object.entries(EVENTS)) {
      const leaks = keysOf(def.payload).filter((k) => PERSONAL.test(k));
      expect(leaks, `${type} payload has personal fields`).toEqual([]);
    }
  });
});

describe('currency codes', () => {
  it('accept only three capital letters', async () => {
    const { CurrencyCode } = await import('../src/index');
    expect(CurrencyCode.safeParse('USD').success).toBe(true);
    for (const bad of ['usd', 'US', 'USDX', 'U$D']) expect(CurrencyCode.safeParse(bad).success).toBe(false);
  });
});
