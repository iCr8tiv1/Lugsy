import { describe, expect, it } from 'vitest';
import { endpoints, type OperationId } from '@lugsy/contracts';
import { createDemoClient } from '../src/demo';

/*
 * The demo stands in for the API, so its answers must have the API's shapes: each one is parsed with
 * the endpoint's own response schema. A demo that drifts from the contracts fails here.
 */

const shape = (op: OperationId, value: unknown) => {
  const r = endpoints[op].response.body.safeParse(value);
  if (!r.success) throw new Error(`${op}: ${r.error.message}`);
  return r.data;
};

describe('the console demo', () => {
  const client = createDemoClient({ today: '2026-03-05', timeZone: 'America/New_York' });
  const call = async (op: OperationId, input: object = {}) => shape(op, await (client.call as (o: string, i: object) => Promise<unknown>)(op, input));

  it('answers every screen’s reads in the API’s shapes', async () => {
    for (const op of ['getMe', 'getMyAccess', 'listRoles', 'listMembers', 'listTechnicians', 'listInvitations', 'listCustomers', 'listJobs', 'listVans', 'listRuleSets'] as const) await call(op);
    await call('getBoard', { query: { date: '2026-03-05' } });
    await call('listShifts', { query: { from: '2026-03-05T00:00:00Z', to: '2026-03-06T00:00:00Z' } });

    const jobs = (await call('listJobs')) as { items: Array<{ id: string }> };
    const jobId = jobs.items[0]!.id;
    for (const op of ['getJob', 'getJobSite', 'listJobMessages', 'getJobCandidates'] as const) await call(op, { params: { jobId } });

    const customers = (await call('listCustomers')) as { items: Array<{ id: string }> };
    await call('getCustomer', { params: { customerId: customers.items[0]!.id } });
  });

  it('shows suggestions in the API’s shapes, and a decision removes one', async () => {
    const open = (await call('listSuggestions', { query: { status: 'proposed', limit: 50 } })) as { items: Array<{ id: string; kind: string; version: number }> };
    expect(open.items.map((s) => s.kind)).toEqual(['late_risk', 'late_risk', 'reorder', 'reorder']);
    const [first] = open.items;
    await expect(call('decideSuggestion', { params: { suggestionId: first!.id }, body: { decision: 'accept', version: first!.version + 1 } })).rejects.toMatchObject({ status: 409 });
    await call('decideSuggestion', { params: { suggestionId: first!.id }, body: { decision: 'reject', version: first!.version, reason: 'Not actually late' } });
    const after = (await call('listSuggestions', { query: { status: 'proposed', limit: 50 } })) as { items: unknown[] };
    expect(after.items).toHaveLength(3);
    await call('refreshSuggestions');
  });

  it('keeps the API’s rules on writes: versions are checked', async () => {
    const jobs = (await call('listJobs')) as { items: Array<{ id: string; version: number; status: string }> };
    const job = jobs.items.find((j) => j.status === 'assigned') ?? jobs.items[0]!;
    await expect(call('transitionJob', { params: { jobId: job.id }, body: { to: 'en_route', version: job.version + 5 } })).rejects.toMatchObject({ status: 409 });
  });
});
