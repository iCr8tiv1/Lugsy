import type { z } from 'zod';
import { RuleSet, type Checklist, type RuleSetVersion } from '@lugsy/contracts';
import { emit, type Tx } from '@lugsy/core';

/*
 * Service Studio price lists. Each save is a numbered version. Drafts can change; publishing freezes
 * a version (a database trigger refuses any change to its rules) and retires the one before it, so
 * every quote can point at exactly the rules that priced it.
 */

type Row = {
  id: string; number: number; status: 'draft' | 'published' | 'retired'; rules: unknown;
  published_at: Date | null; version: number; created_at: Date;
};
const COLUMNS = 'id, number, status, rules, published_at, version, created_at';
const toVersion = (r: Row): RuleSetVersion => ({
  id: r.id,
  number: r.number,
  status: r.status,
  rules: RuleSet.parse(r.rules),
  publishedAt: r.published_at ? r.published_at.toISOString() : null,
  version: r.version,
  createdAt: r.created_at.toISOString(),
});

export async function listRuleSets(tx: Tx): Promise<{ publishedId: string | null; items: RuleSetVersion[] }> {
  const { rows } = await tx.query<Row>(`select ${COLUMNS} from catalog.rule_versions order by number desc limit 200`);
  const items = rows.map(toVersion);
  return { publishedId: items.find((v) => v.status === 'published')?.id ?? null, items };
}

export async function createDraftRuleSet(tx: Tx, rules: z.output<typeof RuleSet>): Promise<RuleSetVersion> {
  // One numbering sequence per organization; the lock makes concurrent saves take turns.
  await tx.query("select pg_advisory_xact_lock(hashtextextended('catalog.rule_versions:' || (select core.current_org_id())::text, 0))");
  const { rows } = await tx.query<Row>(
    `insert into catalog.rule_versions (org_id, number, status, rules)
     values ((select core.current_org_id()),
             (select coalesce(max(number), 0) + 1 from catalog.rule_versions),
             'draft', $1::jsonb)
     returning ${COLUMNS}`,
    [JSON.stringify(rules)],
  );
  const v = toVersion(rows[0] as Row);
  await emit(tx, 'pricing.draft_saved', { type: 'rule_set', id: v.id }, { ruleSetId: v.id, number: v.number, version: v.version });
  return v;
}

export type DraftResult =
  | { ok: true; value: RuleSetVersion }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_draft'; status: 'published' | 'retired' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

async function explainMiss(tx: Tx, id: string): Promise<Exclude<DraftResult, { ok: true }>> {
  const { rows } = await tx.query<{ status: 'draft' | 'published' | 'retired'; version: number }>(
    'select status, version from catalog.rule_versions where id = $1',
    [id],
  );
  const r = rows[0];
  if (!r) return { ok: false, reason: 'not_found' };
  if (r.status !== 'draft') return { ok: false, reason: 'not_draft', status: r.status };
  return { ok: false, reason: 'version_conflict', currentVersion: r.version };
}

export async function updateDraftRuleSet(tx: Tx, id: string, expectedVersion: number, rules: z.output<typeof RuleSet>): Promise<DraftResult> {
  const { rows } = await tx.query<Row>(
    `update catalog.rule_versions set rules = $3::jsonb
      where id = $1 and version = $2 and status = 'draft'
      returning ${COLUMNS}`,
    [id, expectedVersion, JSON.stringify(rules)],
  );
  const row = rows[0];
  if (!row) return explainMiss(tx, id);
  const v = toVersion(row);
  await emit(tx, 'pricing.draft_saved', { type: 'rule_set', id: v.id }, { ruleSetId: v.id, number: v.number, version: v.version });
  return { ok: true, value: v };
}

export async function publishRuleSet(tx: Tx, id: string, expectedVersion: number): Promise<DraftResult> {
  const target = await tx.query<{ status: string; version: number }>('select status, version from catalog.rule_versions where id = $1 for update', [id]);
  const t = target.rows[0];
  if (!t || t.status !== 'draft' || t.version !== expectedVersion) return explainMiss(tx, id);
  // Retire first: the database allows one published version per organization.
  const retired = await tx.query<{ id: string }>(
    "update catalog.rule_versions set status = 'retired' where status = 'published' returning id",
  );
  const { rows } = await tx.query<Row>(
    `update catalog.rule_versions
        set status = 'published', published_at = now(), published_by = (select core.current_user_id())
      where id = $1
      returning ${COLUMNS}`,
    [id],
  );
  const v = toVersion(rows[0] as Row);
  await emit(tx, 'pricing.published', { type: 'rule_set', id: v.id }, { ruleSetId: v.id, number: v.number, retiredRuleSetId: retired.rows[0]?.id ?? null });
  return { ok: true, value: v };
}

/** The price list new quotes use, or null if the organization has not published one. */
export async function getPublishedRuleSet(tx: Tx): Promise<{ id: string; number: number; rules: z.output<typeof RuleSet> } | null> {
  const { rows } = await tx.query<{ id: string; number: number; rules: unknown }>(
    "select id, number, rules from catalog.rule_versions where status = 'published'",
  );
  const r = rows[0];
  return r ? { id: r.id, number: r.number, rules: RuleSet.parse(r.rules) } : null;
}

/**
 * The checklist frozen in a rule set version: what a job booked under it must record before it is
 * installed. Null when the version has none (saved before checklists existed) or is not visible.
 */
export async function checklistForRuleSet(tx: Tx, ruleSetId: string): Promise<Checklist | null> {
  const { rows } = await tx.query<{ rules: unknown }>('select rules from catalog.rule_versions where id = $1', [ruleSetId]);
  const r = rows[0];
  return r ? (RuleSet.parse(r.rules).checklist ?? null) : null;
}

/** The number of a price list version this organization can see, for explaining an old quote. */
export async function ruleSetNumbers(tx: Tx, ids: readonly string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; number: number }>('select id, number from catalog.rule_versions where id = any($1::uuid[])', [ids]);
  return new Map(rows.map((r) => [r.id, r.number]));
}

/** Whether a tire exists in the shared catalog (global, read-only reference data). */
export async function tireProductExists(tx: Tx, productId: string): Promise<boolean> {
  const { rows } = await tx.query('select 1 from catalog.tire_products where id = $1', [productId]);
  return rows.length === 1;
}

export interface TireProductInfo {
  id: string;
  description: string;
  mpn: string | null;
  upc: string | null;
}

const productInfo = (r: { id: string; brand: string; model: string; size: string; identifiers: Record<string, unknown> | null }): TireProductInfo => ({
  id: r.id,
  description: `${r.brand} ${r.model} ${r.size}`,
  mpn: typeof r.identifiers?.mpn === 'string' ? r.identifiers.mpn : null,
  upc: typeof r.identifiers?.upc === 'string' ? r.identifiers.upc : null,
});

/** Names and identifiers (part number, barcode) of catalog tires, for ordering and receiving. */
export async function tireProductsByIds(tx: Tx, ids: readonly string[]): Promise<Map<string, TireProductInfo>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; brand: string; model: string; size: string; identifiers: Record<string, unknown> | null }>(
    'select id, brand, model, size, identifiers from catalog.tire_products where id = any($1::uuid[])',
    [ids],
  );
  return new Map(rows.map((r) => [r.id, productInfo(r)]));
}

/** The catalog tire with this barcode, if any. */
export async function tireProductByUpc(tx: Tx, upc: string): Promise<TireProductInfo | null> {
  const { rows } = await tx.query<{ id: string; brand: string; model: string; size: string; identifiers: Record<string, unknown> | null }>(
    "select id, brand, model, size, identifiers from catalog.tire_products where identifiers->>'upc' = $1 limit 1",
    [upc],
  );
  return rows[0] ? productInfo(rows[0]) : null;
}
