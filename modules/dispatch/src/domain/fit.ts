/**
 * Wheel diameter in inches from a tire size: 225/65R17 → 17, LT265/70R17 → 17, 245/40ZR18 → 18,
 * 33x12.50R15LT → 15, 8.75R16.5 → 16.5. Null when the size is missing or unreadable.
 */
export function rimInches(tireSize: string | null | undefined): number | null {
  if (!tireSize) return null;
  const m = /Z?R(\d{2}(?:\.\d)?)/i.exec(tireSize);
  return m?.[1] ? Number(m[1]) : null;
}

/** The larger wheel of a vehicle's front and rear tire sizes, or null when neither is known. */
export function largestRim(front: string | null | undefined, rear: string | null | undefined): number | null {
  const sizes = [rimInches(front), rimInches(rear)].filter((n): n is number => n !== null);
  return sizes.length === 0 ? null : Math.max(...sizes);
}

/**
 * Whether a van's equipment handles a wheel. A van with no stated limit, or a job whose wheel size is
 * unknown, passes: the check refuses only what it can prove will not work.
 */
export function vanHandles(capabilities: { maxRimIn?: number } | null | undefined, rim: number | null): boolean {
  const max = capabilities?.maxRimIn;
  return rim === null || max === undefined || rim <= max;
}
