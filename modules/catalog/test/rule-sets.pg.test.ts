/**
 * Service Studio price lists against real Postgres.
 * Needs LUGSY_TEST_DATABASE_URL (a freshly migrated database, owner login). `pnpm db:test` provides it.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgTenancy, type Tx } from '@lugsy/core';
import { seedFixture } from '@lugsy/core/testing';
import { createDraftRuleSet, getPublishedRuleSet, listRuleSets, publishRuleSet, updateDraftRuleSet } from '../src/public';

const url = process.env.LUGSY_TEST_DATABASE_URL;
if (!url) throw new Error('LUGSY_TEST_DATABASE_URL is not set. Run this suite through `pnpm db:test`.');
const owner = new pg.Pool({ connectionString: url, max: 8 });
afterAll(() => owner.end());
const tenancy = createPgTenancy(owner, { allowPrivilegedLogin: true });

const ids = { user: randomUUID(), orgA: randomUUID(), orgB: randomUUID(), orgC: randomUUID() };
beforeAll(() =>
  seedFixture(owner, {
    users: [{ id: ids.user, displayName: 'Pricing Pat' }],
    organizations: [
      { id: ids.orgA, name: 'A', kind: 'fleet_operator', planKey: 'fleet' },
      { id: ids.orgB, name: 'B', kind: 'solo_operator', planKey: 'solo' },
      { id: ids.orgC, name: 'C', kind: 'solo_operator', planKey: 'solo' },
    ],
    memberships: [ids.orgA, ids.orgB, ids.orgC].map((orgId) => ({ orgId, userId: ids.user, roleKeys: ['owner'] })),
  }),
);
const inOrg = <T>(orgId: string, fn: (tx: Tx) => Promise<T>) => tenancy.forOrg({ userId: ids.user, orgId, correlationId: randomUUID() }, (s) => fn(s.tx));
const rules = (installCentsPerTire: number) => ({ currency: 'USD', installCentsPerTire, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14 });
const unwrap = <T>(r: { ok: true; value: T } | { ok: false }) => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.value;
};

describe('price lists', () => {
  it('saves numbered drafts, edits them with their version, and publishes one', async () => {
    const d1 = await inOrg(ids.orgA, (tx) => createDraftRuleSet(tx, rules(3000)));
    expect(d1).toMatchObject({ number: 1, status: 'draft', version: 1, publishedAt: null });
    const edited = unwrap(await inOrg(ids.orgA, (tx) => updateDraftRuleSet(tx, d1.id, 1, rules(3200))));
    expect(edited).toMatchObject({ version: 2, rules: { installCentsPerTire: 3200 } });
    expect(await inOrg(ids.orgA, (tx) => updateDraftRuleSet(tx, d1.id, 1, rules(1)))).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 2 });

    const published = unwrap(await inOrg(ids.orgA, (tx) => publishRuleSet(tx, d1.id, 2)));
    expect(published.status).toBe('published');
    expect(published.publishedAt).not.toBeNull();
    expect((await inOrg(ids.orgA, (tx) => getPublishedRuleSet(tx)))?.rules.installCentsPerTire).toBe(3200);

    const events = (await owner.query("select event_type, payload from core.event_log where aggregate_id = $1 order by id", [d1.id])).rows;
    expect(events.map((e) => e.event_type)).toEqual(['pricing.draft_saved', 'pricing.draft_saved', 'pricing.published']);
    expect(events[2]?.payload).toEqual({ ruleSetId: d1.id, number: 1, retiredRuleSetId: null });
  });

  it('retires the previous version when a new one is published, and never changes a published one', async () => {
    const first = unwrap(await inOrg(ids.orgB, async (tx) => publishRuleSet(tx, (await createDraftRuleSet(tx, rules(3000))).id, 1)));
    const second = await inOrg(ids.orgB, (tx) => createDraftRuleSet(tx, rules(3500)));
    unwrap(await inOrg(ids.orgB, (tx) => publishRuleSet(tx, second.id, 1)));

    const list = await inOrg(ids.orgB, (tx) => listRuleSets(tx));
    expect(list.publishedId).toBe(second.id);
    expect(list.items.map((v) => [v.number, v.status])).toEqual([[2, 'published'], [1, 'retired']]);
    expect(await inOrg(ids.orgB, (tx) => updateDraftRuleSet(tx, second.id, 2, rules(1)))).toEqual({ ok: false, reason: 'not_draft', status: 'published' });
    expect(await inOrg(ids.orgB, (tx) => publishRuleSet(tx, first.id, first.version))).toEqual({ ok: false, reason: 'not_draft', status: 'retired' });
    // The database itself refuses a change to published rules, whatever the code does.
    await expect(inOrg(ids.orgB, (tx) => tx.query("update catalog.rule_versions set rules = '{}'::jsonb where id = $1", [second.id]))).rejects.toThrow(/frozen/);
    const retiredEvent = (await owner.query("select payload from core.event_log where aggregate_id = $1 and event_type = 'pricing.published'", [second.id])).rows[0];
    expect(retiredEvent?.payload.retiredRuleSetId).toBe(first.id);
  });

  it('numbers drafts saved at the same moment without gaps or collisions', async () => {
    const made = await Promise.all([1, 2, 3, 4, 5].map((n) => inOrg(ids.orgC, (tx) => createDraftRuleSet(tx, rules(1000 + n)))));
    expect(made.map((v) => v.number).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps each organization’s price lists to itself', async () => {
    const aIds = (await inOrg(ids.orgA, (tx) => listRuleSets(tx))).items.map((v) => v.id);
    const bIds = (await inOrg(ids.orgB, (tx) => listRuleSets(tx))).items.map((v) => v.id);
    expect(aIds.filter((x) => bIds.includes(x))).toEqual([]);
    expect(await inOrg(ids.orgB, (tx) => updateDraftRuleSet(tx, aIds[0] ?? '', 1, rules(1)))).toEqual({ ok: false, reason: 'not_found' });
  });
});
