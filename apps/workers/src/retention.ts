import { randomUUID } from 'node:crypto';
import { expireAbandonedBookings, orgsWithAbandonedBookings } from '@lugsy/booking';
import { flagLateOrders, orgsWithLateOrders } from '@lugsy/supply';
import type { WorkerDb } from '@lugsy/core';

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
