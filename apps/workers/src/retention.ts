import { randomUUID } from 'node:crypto';
import { expireAbandonedBookings, orgsWithAbandonedBookings } from '@lugsy/booking';
import { maintainPingPartitions, orgsWithUpcomingShifts, planTomorrowIfDue } from '@lugsy/dispatch';
import { flagLateOrders, orgsWithLateOrders } from '@lugsy/supply';
import { refreshSuggestions } from '@lugsy/intel';
import { catalogSyncDue, syncCatalog, type CatalogImportSource, type SyncResult } from '@lugsy/catalog';
import { tracer } from './telemetry';
import { orgsWithFlag, type WorkerDb } from '@lugsy/core';

/**
 * Expires online bookings abandoned for a day, organization by organization, so the contact details
 * they held do not linger (ADR 0014). The system role only learns which organizations have some; the
 * work runs inside each organization with events. Returns how many bookings were expired.
 */
export async function sweepAbandonedBookings(db: WorkerDb): Promise<number> {
  const orgs = await db.sweep((tx) => orgsWithAbandonedBookings(tx));
  let expired = 0;
  for (const orgId of orgs) expired += await db.inOrg(orgId, randomUUID(), (tx) => expireAbandonedBookings(tx));
  return expired;
}

/**
 * Flags tire orders past a deadline, organization by organization: each gets a tires_late exception
 * on its job. The system role only learns which organizations have some. Returns how many were flagged.
 */
export async function sweepLateOrders(db: WorkerDb): Promise<number> {
  const orgs = await db.sweep((tx) => orgsWithLateOrders(tx));
  let flagged = 0;
  for (const orgId of orgs) flagged += await db.inOrg(orgId, randomUUID(), (tx) => flagLateOrders(tx));
  return flagged;
}

/**
 * Keeps the GPS trail's daily partitions: the coming days' exist before points arrive, and days past
 * the retention period are dropped, so technicians' location history is not kept longer than needed.
 */
export async function sweepPingPartitions(db: WorkerDb, keepDays: number): Promise<{ created: number; dropped: number; purged: number }> {
  return db.sweep((tx) => maintainPingPartitions(tx, { daysAhead: 7, keepDays }));
}

/**
 * Builds tomorrow's routes for every organization whose planning time has passed and that has no plan
 * for tomorrow yet. One organization's failure does not stop the others. Returns how many plans were built.
 */
export async function sweepPlanning(db: WorkerDb, onError: (orgId: string, e: unknown) => void = () => undefined): Promise<number> {
  const orgs = await db.sweep((tx) => orgsWithUpcomingShifts(tx));
  let built = 0;
  for (const orgId of orgs) {
    try {
      if (await db.inOrg(orgId, randomUUID(), (tx) => planTomorrowIfDue(tx))) built += 1;
    } catch (e) {
      onError(orgId, e);
    }
  }
  return built;
}

/**
 * Runs Intelligence v0's rules for every organization with the intel_suggestions flag on (ADR 0029).
 * One organization's failure does not stop the others. Returns the totals.
 */
export async function sweepSuggestions(db: WorkerDb, now: () => Date = () => new Date(), onError: (orgId: string, e: unknown) => void = () => undefined): Promise<{ created: number; updated: number; expired: number }> {
  const orgs = await db.sweep((tx) => orgsWithFlag(tx, 'intel_suggestions'));
  const total = { created: 0, updated: 0, expired: 0 };
  for (const orgId of orgs) {
    try {
      const r = await db.inOrg(orgId, randomUUID(), (tx) => refreshSuggestions(tx, now()));
      total.created += r.created;
      total.updated += r.updated;
      total.expired += r.expired;
    } catch (e) {
      onError(orgId, e);
    }
  }
  return total;
}

/**
 * Brings the vehicle and tire catalog up to date from its source when it is due (ADR 0035). One
 * transaction as the system role; one worker at a time. Null when it was not due or another worker is on it.
 */
export async function syncCatalogIfDue(db: WorkerDb, source: CatalogImportSource, everyHours: number): Promise<SyncResult | null> {
  return tracer.startActiveSpan('catalog.sync', async (span) => {
    try {
      span.setAttribute('catalog.source', source.code);
      const result = await db.sweep(async (tx) => ((await catalogSyncDue(tx, source.code, everyHours)) ? syncCatalog(tx, source) : null));
      span.setAttribute('catalog.synced', result !== null);
      return result;
    } finally {
      span.end();
    }
  });
}
