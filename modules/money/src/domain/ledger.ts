/**
 * The chart of accounts LUGSY posts to, and the balanced entries for each money movement.
 * Pure: the database also refuses any transaction whose debits and credits differ (ADR 0010).
 */
export const ACCOUNTS = {
  /** Money held by the payment provider for the organization, until it pays out. */
  clearing: 'asset.provider_clearing',
  revenueTires: 'revenue.tires',
  revenueService: 'revenue.service',
  revenueFees: 'revenue.fees',
  discounts: 'revenue.discounts',
  /** Sales tax collected for the tax authority. */
  salesTax: 'liability.sales_tax',
  /** Refunds given back, kept apart from revenue so both stay visible. */
  refunds: 'revenue.refunds',
} as const;

export interface Entry {
  account: string;
  debitCents: number;
  creditCents: number;
  memo: string;
}

type LineKind = 'tire' | 'service' | 'fee' | 'discount' | 'tax';
const CREDIT_ACCOUNT: Record<LineKind, string> = {
  tire: ACCOUNTS.revenueTires,
  service: ACCOUNTS.revenueService,
  fee: ACCOUNTS.revenueFees,
  discount: ACCOUNTS.discounts,
  tax: ACCOUNTS.salesTax,
};

/**
 * A captured payment for a job: the provider holds the money (debit clearing), earned as tire, service
 * and fee revenue, with sales tax owed (credits). Discount lines (negative) become a debit. The lines
 * must add up to the amount captured, or nothing is posted.
 */
export function captureEntries(lines: ReadonlyArray<{ kind: LineKind; totalCents: number }>, amountCents: number): Entry[] {
  const sum = lines.reduce((s, l) => s + l.totalCents, 0);
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('A capture must be a positive whole number of cents');
  if (sum !== amountCents) throw new Error(`Job lines total ${sum} but the payment captured ${amountCents}`);
  const byAccount = new Map<string, number>();
  for (const l of lines) byAccount.set(CREDIT_ACCOUNT[l.kind], (byAccount.get(CREDIT_ACCOUNT[l.kind]) ?? 0) + l.totalCents);
  const entries: Entry[] = [{ account: ACCOUNTS.clearing, debitCents: amountCents, creditCents: 0, memo: 'Payment captured' }];
  for (const [account, cents] of byAccount) {
    if (cents > 0) entries.push({ account, debitCents: 0, creditCents: cents, memo: 'Payment captured' });
    if (cents < 0) entries.push({ account, debitCents: -cents, creditCents: 0, memo: 'Payment captured' });
  }
  return entries;
}

/** A refund: given back to the customer (debit refunds), out of the provider balance (credit clearing). */
export function refundEntries(amountCents: number): Entry[] {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('A refund must be a positive whole number of cents');
  return [
    { account: ACCOUNTS.refunds, debitCents: amountCents, creditCents: 0, memo: 'Refund' },
    { account: ACCOUNTS.clearing, debitCents: 0, creditCents: amountCents, memo: 'Refund' },
  ];
}

export const balances = (entries: readonly Entry[]) => ({
  debitCents: entries.reduce((s, e) => s + e.debitCents, 0),
  creditCents: entries.reduce((s, e) => s + e.creditCents, 0),
});
