/**
 * Quote engine v1.1 — pure and deterministic.
 * Same inputs (job + published rule set) always give the same lines and totals.
 * No database, network, clock or randomness: those are passed in by the caller.
 * v1.1 adds wheels (on their own or as a package with tires) and catalog prices from a list price and a
 * markup rule (ADR 0035). A tires-only job prices exactly as in v1.0.
 */
export const ENGINE_VERSION = 'quote-engine@1.1.0';

export interface RuleSet {
  ruleVersionId: string;
  currency: string;
  installCentsPerTire: number;
  valveCentsPerTire: number;
  disposalCentsPerTire: number;
  mobileFeeCents: number;
  /** Tax rate on tires and parts, in basis points (700 = 7%). */
  taxBasisPoints: number;
  /** Fitting a new wheel to the hub (hub rings, lug check, torque), per wheel. Needed only to price wheels. */
  wheelInstallCentsPerWheel?: number | undefined;
}

export interface QuoteInput {
  tirePriceCents: number;
  /**
   * New tires. With wheels and no tires (0), the customer's own tires move onto the new wheels:
   * each is still mounted and balanced, so the install charge applies per wheel.
   */
  tireCount: number;
  /** New wheels: on their own, or a package with the same number of new tires. */
  wheel?: { unitCents: number; count: number } | undefined;
}

export interface QuoteLine {
  kind: 'tire' | 'wheel' | 'service' | 'fee' | 'tax';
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
  const wheel = input.wheel;
  if (!wheel) {
    if (!Number.isInteger(input.tireCount) || input.tireCount < 1 || input.tireCount > 6) throw new Error('tireCount must be 1–6');
  } else {
    if (!Number.isInteger(wheel.unitCents) || wheel.unitCents < 0) throw new Error('wheel.unitCents must be a non-negative integer');
    if (!Number.isInteger(wheel.count) || wheel.count < 1 || wheel.count > 6) throw new Error('wheel.count must be 1–6');
    if (input.tireCount !== 0 && input.tireCount !== wheel.count) throw new Error('a package has one new tire per new wheel');
    if (rules.wheelInstallCentsPerWheel === undefined) throw new Error('these price rules do not price wheels');
  }

  const lines: QuoteLine[] = [];
  if (!wheel) {
    // v1.0, unchanged: new tires on the customer's wheels; the old tires are disposed of.
    lines.push(
      line('tire', 'tire', input.tireCount, input.tirePriceCents),
      line('service', 'install', input.tireCount, rules.installCentsPerTire),
      line('service', 'valve', input.tireCount, rules.valveCentsPerTire),
      line('fee', 'disposal', input.tireCount, rules.disposalCentsPerTire),
    );
  } else {
    // New wheels. The customer keeps the old wheels (with their tires on a package), so nothing is disposed of.
    if (input.tireCount > 0) lines.push(line('tire', 'tire', input.tireCount, input.tirePriceCents));
    lines.push(
      line('wheel', 'wheel', wheel.count, wheel.unitCents),
      line('service', 'install', wheel.count, rules.installCentsPerTire),
      line('service', 'valve', wheel.count, rules.valveCentsPerTire),
      line('service', 'wheel_install', wheel.count, rules.wheelInstallCentsPerWheel ?? 0),
    );
  }
  lines.push(line('fee', 'mobile', 1, rules.mobileFeeCents));
  const subtotalCents = lines.reduce((s, l) => s + l.totalCents, 0);
  const taxable = lines.filter((l) => l.code === 'tire' || l.code === 'valve' || l.code === 'wheel').reduce((s, l) => s + l.totalCents, 0);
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

// Catalog prices --------------------------------------------------------------------------------

export type PriceRounding = 'cent' | 'dollar' | 'ninety_nine';

/**
 * A catalog product's selling price: its list price moved by a markup in basis points (1000 = +10%,
 * -500 = 5% off), then rounded. "dollar" rounds half up to whole dollars; "ninety_nine" ends the price
 * in .99 at or above the marked-up price. Never below one cent.
 */
export function catalogUnitPrice(listCents: number, markupBp: number, rounding: PriceRounding): number {
  if (!Number.isInteger(listCents) || listCents < 0) throw new Error('listCents must be a non-negative integer');
  if (!Number.isInteger(markupBp) || markupBp < -9000 || markupBp > 50000) throw new Error('markupBp must be a whole number from -9000 to 50000');
  const raw = Math.floor((listCents * (10000 + markupBp) + 5000) / 10000);
  let cents = raw;
  if (rounding === 'dollar') cents = Math.floor((raw + 50) / 100) * 100;
  if (rounding === 'ninety_nine') cents = Math.ceil((raw + 1) / 100) * 100 - 1;
  return Math.max(1, cents);
}
