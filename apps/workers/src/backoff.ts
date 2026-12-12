/**
 * Seconds to wait before attempt `attempts + 1`: 10 s, 20 s, 40 s … capped at 1 hour, with up to 20%
 * jitter so a burst of failures does not retry in lockstep. `random` is passed in (0 ≤ r < 1).
 */
export function retryDelaySeconds(attempts: number, random: number): number {
  const base = Math.min(3600, 10 * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (1 + 0.2 * random));
}
