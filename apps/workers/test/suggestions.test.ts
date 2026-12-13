import { describe, expect, it } from 'vitest';
import type { Tx, WorkerDb } from '@lugsy/core';
import { sweepSuggestions } from '../src/retention';

/* The suggestions sweep: runs per flagged organization, and one organization's failure does not stop the rest. */

describe('the suggestions sweep', () => {
  it('visits every flagged organization and carries on past a failure', async () => {
    const visited: string[] = [];
    const sweepSql: string[] = [];
    // A transaction with no data: the rules find nothing and nothing is open.
    const empty = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Tx;
    const db = {
      sweep: async <T,>(fn: (tx: Tx) => Promise<T>) =>
        fn({ query: async (sql: string) => (sweepSql.push(sql), { rows: [{ id: 'org-a' }, { id: 'org-bad' }, { id: 'org-c' }] }) } as unknown as Tx),
      inOrg: async <T,>(orgId: string, _correlationId: string, fn: (tx: Tx) => Promise<T>) => {
        visited.push(orgId);
        if (orgId === 'org-bad') throw new Error('database fell over');
        return fn(empty);
      },
    } as unknown as WorkerDb;
    const errors: string[] = [];
    const total = await sweepSuggestions(db, () => new Date('2026-03-05T15:00:00Z'), (orgId) => errors.push(orgId));
    expect(total).toEqual({ created: 0, updated: 0, expired: 0 });
    expect(visited).toEqual(['org-a', 'org-bad', 'org-c']);
    expect(errors).toEqual(['org-bad']);
    expect(sweepSql[0]).toMatch(/core\.orgs_with_flag/);
  });
});
