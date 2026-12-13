import { describe, expect, it } from 'vitest';
import type { JobChecklist, TechDay } from '@lugsy/contracts';
import { checklistView, dayView, memoryBlobs, memoryPersistence, nextFieldStatus, Outbox, pendingStatus, PingBuffer } from '../src/index';

const J = '0190f3c4-0000-7000-8000-000000000001';
const at = (m: number) => new Date(Date.UTC(2026, 11, 14, 15, m)).toISOString();

function item(key: string, kind: 'confirm' | 'measure' | 'photo' | 'signature', extra: Partial<JobChecklist['items'][number]> = {}) {
  return { key, label: key, kind, required: true, unit: null, min: null, max: null, photoKind: null, done: false, value: null, mediaId: null, at: null, version: 0, ...extra };
}
const server: JobChecklist = {
  jobId: J,
  items: [item('photo_before', 'photo'), item('torque_lugs', 'measure', { unit: 'ft_lb', min: 50, max: 200 }), item('tpms_reset', 'confirm', { required: false })],
  complete: false,
  missing: ['photo_before', 'torque_lugs'],
};

async function outbox() {
  let n = 0;
  const o = new Outbox({ client: { call: async () => ({}), withOrg: () => { throw new Error('unused'); } } as never, persistence: memoryPersistence(), blobs: memoryBlobs(), upload: async () => ({ status: 200 }), newId: () => `id-${(n += 1)}` });
  await o.open();
  return o;
}

describe('the offline view', () => {
  it('moves a job forward by queued progress, never backward', async () => {
    const o = await outbox();
    expect(pendingStatus(J, 'assigned', o.snapshot().queue)).toBe('assigned');
    await o.call('recordProgress', { params: { jobId: J }, body: { to: 'en_route', at: at(0) } }, { label: '' });
    await o.call('recordProgress', { params: { jobId: J }, body: { to: 'on_site', at: at(20) } }, { label: '' });
    expect(pendingStatus(J, 'assigned', o.snapshot().queue)).toBe('on_site');
    expect(pendingStatus(J, 'installed', o.snapshot().queue)).toBe('installed');
    expect(pendingStatus('other', 'assigned', o.snapshot().queue)).toBe('assigned');
  });

  it('shows queued steps and photos as done, and the checklist complete once they are', async () => {
    const o = await outbox();
    await o.call('recordStep', { params: { jobId: J, stepKey: 'torque_lugs' }, body: { at: at(30), value: 90 } }, { label: '' });
    let view = checklistView(server, o.snapshot().queue);
    expect(view.items[1]).toMatchObject({ done: true, value: 90, pending: true });
    expect(view.complete).toBe(false);
    await o.photo({ jobId: J, mediaKind: 'before', file: new Blob([new Uint8Array([1])]), contentType: 'image/jpeg', takenAt: at(31), step: { key: 'photo_before', at: at(31) }, label: '' });
    view = checklistView(server, o.snapshot().queue);
    expect(view.items[0]).toMatchObject({ done: true, pending: true, blobId: expect.any(String) });
    expect(view).toMatchObject({ complete: true, missing: [] });
  });

  it('keeps a later server recording over an older queued one', async () => {
    const o = await outbox();
    await o.call('recordStep', { params: { jobId: J, stepKey: 'torque_lugs' }, body: { at: at(30), value: 90 } }, { label: '' });
    const newer = { ...server, items: server.items.map((i) => (i.key === 'torque_lugs' ? { ...i, done: true, value: 110, at: at(40) } : i)) };
    expect(checklistView(newer, o.snapshot().queue).items[1]).toMatchObject({ value: 110, pending: false });
  });

  it('moves the day on with the queue', async () => {
    const o = await outbox();
    const day = { date: '2026-12-14', timeZone: 'America/New_York', shift: null, van: null, otherJobs: [], stops: [{ jobId: J, sequence: 1, status: 'assigned', window: { start: at(0), end: at(120) }, eta: at(0), departAt: at(60), late: false, city: 'Tampa', point: null, tires: [], checklist: { required: 2, done: 0 } }] } satisfies TechDay;
    await o.call('recordProgress', { params: { jobId: J }, body: { to: 'en_route', at: at(0) } }, { label: '' });
    await o.call('recordStep', { params: { jobId: J, stepKey: 'torque_lugs' }, body: { at: at(30), value: 90 } }, { label: '' });
    const view = dayView(day, o.snapshot().queue, new Map([[J, server]]));
    expect(view.stops[0]).toMatchObject({ status: 'en_route', checklist: { required: 2, done: 1 } });
  });

  it('names the next field status', () => {
    expect(['assigned', 'en_route', 'on_site', 'installed', 'paid'].map(nextFieldStatus)).toEqual(['en_route', 'on_site', 'installed', null, null]);
  });
});

describe('the ping buffer', () => {
  it('drops inaccurate and too-frequent points and queues batches of at most 500', async () => {
    const calls: Array<{ points: unknown[] }> = [];
    const buffer = new PingBuffer({ call: (async (_op: string, input: { body: { points: unknown[] } }) => { calls.push(input.body); return {} as never; }) as never }, { minGapMs: 1000 });
    const base = Date.UTC(2026, 11, 14, 15);
    expect(buffer.add({ at: new Date(base).toISOString(), lat: 27.9, lng: -82.4, accuracyM: 500 })).toBe(false);
    expect(buffer.add({ at: new Date(base).toISOString(), lat: 27.9, lng: -82.4, accuracyM: 10, speedMps: 400 })).toBe(true);
    expect(buffer.add({ at: new Date(base + 500).toISOString(), lat: 27.9, lng: -82.4 })).toBe(false);
    for (let i = 1; i <= 600; i += 1) buffer.add({ at: new Date(base + i * 1000).toISOString(), lat: 27.9, lng: -82.4 });
    expect(await buffer.flush()).toBe(601);
    expect(calls.map((c) => c.points.length)).toEqual([500, 101]);
    expect(calls[0]!.points[0]).toEqual({ at: new Date(base).toISOString(), lat: 27.9, lng: -82.4, accuracyM: 10 });
    expect(buffer.size).toBe(0);
  });
});
