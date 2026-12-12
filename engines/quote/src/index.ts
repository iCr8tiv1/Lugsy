/**
 * Quote engine v1 — pure and deterministic.
 * Same inputs (job + published rule set) always give the same lines and totals.
 * No database, network, clock or randomness: those are passed in by the caller.
 */
export const ENGINE_VERSION = 'quote-engine@1.0.0';

export interface RuleSet {
  ruleVersionId: string;
  currency: string;
  installCentsPerTire: number;
  valveCentsPerTire: number;
  disposalCentsPerTire: number;
  mobileFeeCents: number;
  /** Tax rate on tires and parts, in basis points (700 = 7%). */
  taxBasisPoints: number;
}

export interface QuoteInput {
  tirePriceCents: number;
  tireCount: number;
}

export interface QuoteLine {
  kind: 'tire' | 'service' | 'fee' | 'tax';
  code: string;
  quantity: number;
  unitCents: number;
  totalCents: number;
}

export interface Quote {
  engineVersion: string;
  ruleVersionId: string;
  currency: string;
  lines: QuoteLine[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

const line = (kind: QuoteLine['kind'], code: string, quantity: number, unitCents: number): QuoteLine => ({
  kind,
  code,
  quantity,
  unitCents,
  totalCents: quantity * unitCents,
});

/** Banker's-safe rounding of basis-point tax to whole cents (half up). */
const taxOf = (cents: number, basisPoints: number): number => Math.floor((cents * basisPoints + 5000) / 10000);

export function priceJob(input: QuoteInput, rules: RuleSet): Quote {
  if (!Number.isInteger(input.tirePriceCents) || input.tirePriceCents < 0) throw new Error('tirePriceCents must be a non-negative integer');
  if (!Number.isInteger(input.tireCount) || input.tireCount < 1 || input.tireCount > 6) throw new Error('tireCount must be 1–6');

  const lines: QuoteLine[] = [
    line('tire', 'tire', input.tireCount, input.tirePriceCents),
    line('service', 'install', input.tireCount, rules.installCentsPerTire),
    line('service', 'valve', input.tireCount, rules.valveCentsPerTire),
    line('fee', 'disposal', input.tireCount, rules.disposalCentsPerTire),
    line('fee', 'mobile', 1, rules.mobileFeeCents),
  ];
  const subtotalCents = lines.reduce((s, l) => s + l.totalCents, 0);
  const taxable = lines.filter((l) => l.code === 'tire' || l.code === 'valve').reduce((s, l) => s + l.totalCents, 0);
  const taxCents = taxOf(taxable, rules.taxBasisPoints);
  lines.push(line('tax', 'sales_tax', 1, taxCents));

  return {
    engineVersion: ENGINE_VERSION,
    ruleVersionId: rules.ruleVersionId,
    currency: rules.currency,
    lines,
    subtotalCents,
    taxCents,
    totalCents: subtotalCents + taxCents,
  };
}
