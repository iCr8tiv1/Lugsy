import type { Tracking, TrackingPhase } from '@lugsy/contracts';
import { planningFacts } from '@lugsy/booking';
import { memberDisplayName, organizationProfile, type Tx } from '@lugsy/core';
import { arrivalMinutes } from '@lugsy/dispatch-engine';
import { trackingFacts } from '@lugsy/jobs';
import { getDispatchSettings } from './planning';

/*
 * The customer's tracking page (ADR 0028). Whoever holds the link sees how the job is going, the
 * technician's first name and, only while they are on the way, where the van is and roughly when it
 * arrives. The customer's own address is used for the estimate and never returned.
 */

/** A van position older than this is not shown: the phone lost signal or stopped sharing. */
export const FRESH_POSITION_MS = 10 * 60_000;

export function phaseOf(status: string): TrackingPhase {
  switch (status) {
    case 'en_route': return 'on_the_way';
    case 'on_site': return 'arrived';
    case 'installed': case 'paid': case 'closed': return 'done';
    case 'on_hold': return 'on_hold';
    case 'cancelled': case 'failed': return 'cancelled';
    default: return 'scheduled';
  }
}

const firstName = (displayName: string) => displayName.trim().split(/\s+/)[0] ?? '';

/** Runs in the job's organization as system work (the link was checked first). Null when the job is gone. */
export async function trackJob(tx: Tx, jobId: string, now: Date): Promise<Tracking | null> {
  const job = await trackingFacts(tx, jobId);
  const org = await organizationProfile(tx);
  if (!job || !org) return null;
  const phase = phaseOf(job.status);

  let technician: Tracking['technician'] = null;
  const assignedNow = ['assigned', 'en_route', 'on_site', 'installed', 'paid', 'closed'].includes(job.status);
  if (job.assignedUserId && assignedNow) {
    const name = await memberDisplayName(tx, job.assignedUserId);
    const first = name ? firstName(name) : '';
    if (first) technician = { firstName: first };
  }

  let van: Tracking['van'] = null;
  let etaMinutes: number | null = null;
  if (phase === 'on_the_way' && job.assignedVanId) {
    const { rows } = await tx.query<{ lat: number; lng: number; heading_deg: number | null; at: Date }>(
      `select extensions.st_y(point::extensions.geometry) as lat, extensions.st_x(point::extensions.geometry) as lng, heading_deg, at
         from dispatch.van_positions where van_id = $1 and at > $2`,
      [job.assignedVanId, new Date(now.getTime() - FRESH_POSITION_MS)],
    );
    const p = rows[0];
    if (p) {
      van = { lat: p.lat, lng: p.lng, headingDeg: p.heading_deg, at: p.at.toISOString() };
      const site = (await planningFacts(tx, { locationIds: [job.locationId], vehicleIds: [] })).locations.get(job.locationId);
      if (site) etaMinutes = arrivalMinutes({ lat: p.lat, lng: p.lng }, site, await getDispatchSettings(tx));
    }
  }

  return {
    company: { name: org.name },
    phase,
    window: job.window,
    timeZone: org.timeZone,
    technician,
    van,
    etaMinutes,
    asOf: now.toISOString(),
  };
}
