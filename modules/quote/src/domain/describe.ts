import type { QuoteLine } from '@lugsy/quote-engine';

/** What the customer reads on each engine line. The tire line uses the tire's own description. */
const DESCRIPTIONS: Record<string, string> = {
  install: 'Mounting and balancing',
  valve: 'New valve stem',
  disposal: 'Old tire disposal',
  wheel_install: 'Wheel fitting (hub rings, torque)',
  mobile: 'Mobile service fee',
  sales_tax: 'Sales tax',
};

export function describeLine(line: QuoteLine, tireDescription: string, wheelDescription = 'Wheel'): string {
  if (line.code === 'tire') return tireDescription;
  if (line.code === 'wheel') return wheelDescription;
  return DESCRIPTIONS[line.code] ?? line.code;
}
