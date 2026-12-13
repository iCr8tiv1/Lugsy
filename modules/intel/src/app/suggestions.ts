import type { Suggestion } from '@lugsy/contracts';
import { emit, organizationProfile, type Tx } from '@lugsy/core';
import { boardFor, localDay, trackJob } from '@lugsy/dispatch';
import { stockUsage } from '@lugsy/supply';
import {
  DEFAULT_LATE_RISK,
  DEFAULT_REORDER,
  RULES_MODEL,
  RULES_VERSION,
  lateRisks,
  reorderNeeds,
  type LateRiskSettings,
  type ReorderSettings,
  type RouteStop,
} from '../domain/rules';

/*
 * Intelligence v0 (ADR 0029): runs the rules for the current organization and keeps intel.suggestions
 * in step. One open suggestion per subject: a new finding opens one, a changed finding refreshes it, a
 * finding that went away expires it. A person's decision stands: once they accept or reject one, the
 * same job is not suggested again that day, the same tire not for a week. Every change is an event.
 */

type Kind = Suggestion['kind'];
type Detail = Suggestion['detail'];
interface Finding {
  kind: Kind;
  subjectType: 'job' | 'tire_product';
  subjectId: string;
  detail: Detail;
  input: unknown;
}

export interface IntelSettings {
  lateRisk: LateRiskSettings;
  reorder: ReorderSettings;
}
export const DEFAULT_SETTINGS: IntelSettings = { lateRisk: DEFAULT_LATE_RISK, reorder: DEFAULT_REORDER };

/** How long a decision keeps the same subject from being suggested again. */
const SNOOZE: Record<Kind, string> = { late_risk: '18 hours', reorder: '7 days' };

export async function findings(tx: Tx, now: Date, settings: IntelSettings = DEFAULT_SETTINGS): Promise<Finding[]> {
  const org = await organizationProfile(tx);
  if (!org) return [];
  const out: Finding[] = [];

  // Jobs at risk of running late, technician by technician, on today's board.
  const board = await boardFor(tx, localDay(now.getTime(), org.timeZone));
  for (const route of board.routes) {
    const stops: RouteStop[] = route.stops
      .filter((s) => !s.waitingForTires && s.assignedUserId === route.technician.userId)
      .map((s) => ({ jobId: s.jobId, status: s.status, windowStartMs: Date.parse(s.window.start), windowEndMs: Date.parse(s.window.end), plannedArrivalMs: Date.parse(s.eta), plannedDepartMs: Date.parse(s.departAt) }));
    const live = new Map<string, number>();
    for (const s of stops.filter((x) => x.status === 'en_route')) {
      const t = await trackJob(tx, s.jobId, now);
      if (t?.etaMinutes != null) live.set(s.jobId, now.getTime() + t.etaMinutes * 60_000);
    }
    for (const r of lateRisks(route.technician.userId, stops, now.getTime(), live, settings.lateRisk)) {
      out.push({
        kind: 'late_risk',
        subjectType: 'job',
        subjectId: r.jobId,
        detail: { kind: 'late_risk', jobId: r.jobId, technicianUserId: r.technicianUserId, projectedArrival: new Date(r.projectedArrivalMs).toISOString(), windowEnd: new Date(r.windowEndMs).toISOString(), minutesLate: r.minutesLate, basis: r.basis },
        input: { routeId: route.routeId, now: now.toISOString(), stops, live: Object.fromEntries(live), settings: settings.lateRisk },
      });
    }
  }

  // Tires to reorder.
  const since = new Date(now.getTime() - settings.reorder.lookbackDays * 86_400_000);
  const usage = await stockUsage(tx, since);
  for (const n of reorderNeeds(usage, settings.reorder)) {
    out.push({
      kind: 'reorder',
      subjectType: 'tire_product',
      subjectId: n.productId,
      detail: { kind: 'reorder', ...n },
      input: { since: since.toISOString(), usage: usage.find((u) => u.productId === n.productId), settings: settings.reorder },
    });
  }
  return out;
}

/** Whether an open suggestion's detail changed enough to refresh it (small drifts are left alone). */
function changed(before: Detail, after: Detail): boolean {
  if (before.kind === 'late_risk' && after.kind === 'late_risk') return Math.abs(before.minutesLate - after.minutesLate) >= 5 || before.basis !== after.basis;
  if (before.kind === 'reorder' && after.kind === 'reorder') return before.quantity !== after.quantity || before.freeOnHand !== after.freeOnHand || before.onOrder !== after.onOrder;
  return true;
}

export async function refreshSuggestions(tx: Tx, now: Date, settings: IntelSettings = DEFAULT_SETTINGS): Promise<{ created: number; updated: number; expired: number }> {
  const found = await findings(tx, now, settings);
  const open = (await tx.query<{ id: string; kind: Kind; subject_type: string; subject_id: string; output: Detail }>(
    "select id, kind, subject_type, subject_id, output from intel.suggestions where status = 'proposed' and model = $1 for update",
    [RULES_MODEL],
  )).rows;
  const openByKey = new Map(open.map((o) => [`${o.kind}:${o.subject_id}`, o]));
  const counts = { created: 0, updated: 0, expired: 0 };

  for (const f of found) {
    const key = `${f.kind}:${f.subjectId}`;
    const existing = openByKey.get(key);
    openByKey.delete(key);
    const payload = { kind: f.kind, subjectType: f.subjectType, subjectId: f.subjectId };
    if (existing) {
      if (!changed(existing.output, f.detail)) continue;
      await tx.query('update intel.suggestions set output = $2, input = $3, version = version + 1 where id = $1', [existing.id, JSON.stringify(f.detail), JSON.stringify(f.input)]);
      await emit(tx, 'suggestion.updated', { type: 'suggestion', id: existing.id }, { suggestionId: existing.id, ...payload, status: 'proposed' });
      counts.updated += 1;
      continue;
    }
    const snoozed = await tx.query(
      `select 1 from intel.suggestions where kind = $1 and subject_id = $2 and status in ('accepted', 'rejected') and decided_at > now() - $3::interval limit 1`,
      [f.kind, f.subjectId, SNOOZE[f.kind]],
    );
    if (snoozed.rows.length > 0) continue;
    const inserted = await tx.query<{ id: string }>(
      `insert into intel.suggestions (org_id, kind, subject_type, subject_id, input, output, model, model_version)
       values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7)
       on conflict (org_id, kind, subject_id) where status = 'proposed' do nothing
       returning id`,
      [f.kind, f.subjectType, f.subjectId, JSON.stringify(f.input), JSON.stringify(f.detail), RULES_MODEL, RULES_VERSION],
    );
    const id = inserted.rows[0]?.id;
    if (!id) continue; // another run opened it a moment ago
    await emit(tx, 'suggestion.created', { type: 'suggestion', id }, { suggestionId: id, ...payload, status: 'proposed' });
    counts.created += 1;
  }

  // What the rules no longer find has resolved itself (the job is back on time, the tires came in).
  for (const o of openByKey.values()) {
    await tx.query("update intel.suggestions set status = 'expired', version = version + 1 where id = $1", [o.id]);
    await emit(tx, 'suggestion.expired', { type: 'suggestion', id: o.id }, { suggestionId: o.id, kind: o.kind, subjectType: o.subject_type, subjectId: o.subject_id, status: 'expired' });
    counts.expired += 1;
  }
  return counts;
}

type Row = {
  id: string;
  kind: Kind;
  status: Suggestion['status'];
  subject_type: string;
  subject_id: string;
  output: Detail;
  model: string;
  model_version: string;
  created_at: Date;
  updated_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  reason: string | null;
  version: number;
};
const COLUMNS = 'id, kind, status, subject_type, subject_id, output, model, model_version, created_at, updated_at, decided_at, decided_by, reason, version';
const toView = (r: Row): Suggestion => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  detail: r.output,
  model: r.model,
  modelVersion: r.model_version,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  decidedBy: r.decided_by,
  reason: r.reason,
  version: r.version,
});

/** Open suggestions most urgent first (latest jobs, then the tires about to run out); others newest first. */
export async function listSuggestions(tx: Tx, q: { status: Suggestion['status']; limit: number }): Promise<Suggestion[]> {
  const order =
    q.status === 'proposed'
      ? `(kind = 'late_risk') desc, (output->>'minutesLate')::int desc nulls last, (output->>'daysOfCover')::numeric asc nulls last, created_at desc`
      : 'coalesce(decided_at, updated_at) desc';
  const { rows } = await tx.query<Row>(`select ${COLUMNS} from intel.suggestions where status = $1 and kind in ('late_risk', 'reorder') order by ${order} limit $2`, [q.status, q.limit]);
  return rows.map(toView);
}

export type DecideResult =
  | { ok: true; suggestion: Suggestion }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'already_decided'; status: Suggestion['status'] }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

/** A person's decision. The signed-in user is recorded from the request's transaction. */
export async function decideSuggestion(tx: Tx, suggestionId: string, d: { decision: 'accept' | 'reject'; version: number; reason?: string | undefined }): Promise<DecideResult> {
  const cur = (await tx.query<Row>(`select ${COLUMNS} from intel.suggestions where id = $1 for update`, [suggestionId])).rows[0];
  if (!cur) return { ok: false, reason: 'not_found' };
  if (cur.status !== 'proposed') return { ok: false, reason: 'already_decided', status: cur.status };
  if (cur.version !== d.version) return { ok: false, reason: 'version_conflict', currentVersion: cur.version };
  const status = d.decision === 'accept' ? 'accepted' : 'rejected';
  const r = (await tx.query<Row>(
    `update intel.suggestions set status = $2, decided_at = now(), decided_by = (select core.current_user_id()), reason = $3, version = version + 1
      where id = $1 returning ${COLUMNS}`,
    [suggestionId, status, d.reason ?? null],
  )).rows[0]!;
  await emit(tx, status === 'accepted' ? 'suggestion.accepted' : 'suggestion.rejected', { type: 'suggestion', id: r.id }, { suggestionId: r.id, kind: r.kind, subjectType: r.subject_type, subjectId: r.subject_id, status });
  return { ok: true, suggestion: toView(r) };
}
