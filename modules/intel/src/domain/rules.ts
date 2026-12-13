/*
 * Intelligence v0: rule-based suggestions (ADR 0029). Pure: every input, including the time, is passed
 * in, so each rule is tested on its own. The thresholds are settings with defaults, not constants
 * buried in the rules, so a company's values can move into versioned config without touching them.
 */

export const RULES_MODEL = 'rules';
export const RULES_VERSION = 'intel-rules-1';

export const DONE_STATUSES: ReadonlySet<string> = new Set(['installed', 'paid', 'closed', 'cancelled', 'failed', 'on_hold']);

// Late risk ---------------------------------------------------------------

export interface RouteStop {
  jobId: string;
  status: string;
  windowStartMs: number;
  windowEndMs: number;
  /** The plan's arrival and departure for this stop. */
  plannedArrivalMs: number;
  plannedDepartMs: number;
}

export interface LateRiskSettings {
  /** Minutes past the window's end that still count as on time. */
  graceMinutes: number;
}
export const DEFAULT_LATE_RISK: LateRiskSettings = { graceMinutes: 10 };

export interface LateRisk {
  jobId: string;
  technicianUserId: string;
  projectedArrivalMs: number;
  windowEndMs: number;
  minutesLate: number;
  /** live: from the van's position; projected: the plan, pushed back by how far behind the day is. */
  basis: 'live' | 'projected';
}

/**
 * Walks one technician's route in order from now, carrying delays forward: a stop starts when the
 * technician can get there (after the previous stop, plus the planned drive) and not before its window
 * opens, and lasts as long as the plan says. A job on the way uses the van's live arrival estimate when
 * there is one. Reports the stops whose arrival falls after the window closes (plus the grace).
 */
export function lateRisks(
  technicianUserId: string,
  stops: readonly RouteStop[],
  nowMs: number,
  liveArrivalMs: ReadonlyMap<string, number>,
  settings: LateRiskSettings = DEFAULT_LATE_RISK,
): LateRisk[] {
  const out: LateRisk[] = [];
  const ordered = [...stops].sort((a, b) => a.plannedArrivalMs - b.plannedArrivalMs);
  let freeAtMs = nowMs; // when the technician can next set off
  let prevPlannedDepartMs: number | null = null;
  for (const s of ordered) {
    const plannedDriveMs = Math.max(0, s.plannedArrivalMs - (prevPlannedDepartMs ?? s.plannedArrivalMs));
    const serviceMs = Math.max(0, s.plannedDepartMs - s.plannedArrivalMs);
    prevPlannedDepartMs = s.plannedDepartMs;
    if (DONE_STATUSES.has(s.status)) continue;

    let arrivalMs: number;
    let basis: LateRisk['basis'] = 'projected';
    if (s.status === 'on_site') {
      // Already there: they leave when the plan says, or a few minutes from now if the job is running over.
      freeAtMs = Math.max(s.plannedDepartMs, nowMs + 5 * 60_000);
      continue;
    } else if (s.status === 'en_route') {
      const live = liveArrivalMs.get(s.jobId);
      basis = live === undefined ? 'projected' : 'live';
      arrivalMs = live ?? Math.max(nowMs, s.plannedArrivalMs);
    } else {
      arrivalMs = Math.max(s.plannedArrivalMs, freeAtMs + plannedDriveMs);
    }

    const lateMs = arrivalMs - s.windowEndMs;
    if (lateMs > settings.graceMinutes * 60_000) {
      out.push({ jobId: s.jobId, technicianUserId, projectedArrivalMs: arrivalMs, windowEndMs: s.windowEndMs, minutesLate: Math.round(lateMs / 60_000), basis });
    }
    freeAtMs = Math.max(arrivalMs, s.windowStartMs) + serviceMs;
  }
  return out;
}

// Reorder -----------------------------------------------------------------

export interface StockUsage {
  productId: string;
  description: string;
  /** In hubs and vans, minus tires already received for jobs not yet fitted. */
  freeOnHand: number;
  /** On stock orders not received yet (not those bought for a job). */
  onOrder: number;
  /** Fitted from stock (not bought for the job) during the lookback. */
  usedFromStock: number;
}

export interface ReorderSettings {
  lookbackDays: number;
  /** Days a reorder takes to arrive: stock lasting fewer days than this needs ordering now. */
  leadDays: number;
  /** Days of stock to order up to. */
  coverDays: number;
  /** Tires fitted from stock in the lookback before an item counts as stocked. */
  minUsed: number;
}
export const DEFAULT_REORDER: ReorderSettings = { lookbackDays: 28, leadDays: 7, coverDays: 21, minUsed: 4 };

export interface ReorderNeed {
  productId: string;
  description: string;
  freeOnHand: number;
  onOrder: number;
  usedFromStock: number;
  perWeek: number;
  /** Days the free and ordered stock lasts at the recent rate. */
  daysOfCover: number;
  /** Tires to order, in pairs, to reach coverDays. */
  quantity: number;
}

export function reorderNeeds(items: readonly StockUsage[], settings: ReorderSettings = DEFAULT_REORDER): ReorderNeed[] {
  const out: ReorderNeed[] = [];
  for (const i of items) {
    if (i.usedFromStock < settings.minUsed) continue;
    const perDay = i.usedFromStock / settings.lookbackDays;
    const available = Math.max(0, i.freeOnHand) + Math.max(0, i.onOrder);
    const daysOfCover = available / perDay;
    if (daysOfCover >= settings.leadDays) continue;
    const short = Math.ceil(perDay * settings.coverDays - available);
    const quantity = Math.max(2, short + (short % 2)); // tires go on in pairs
    out.push({
      productId: i.productId,
      description: i.description,
      freeOnHand: i.freeOnHand,
      onOrder: i.onOrder,
      usedFromStock: i.usedFromStock,
      perWeek: Math.round(perDay * 7 * 10) / 10,
      daysOfCover: Math.floor(daysOfCover * 10) / 10,
      quantity,
    });
  }
  return out.sort((a, b) => a.daysOfCover - b.daysOfCover);
}
