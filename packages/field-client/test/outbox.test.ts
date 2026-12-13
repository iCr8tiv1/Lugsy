import { describe, expect, it } from 'vitest';
import type { ProblemDetails } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';
import { memoryBlobs, memoryPersistence, Outbox, type QueuedPhoto, type Uploader } from '../src/index';

/**
 * A fake server: answers by operation, keeps an idempotency store like the real one (same key, same
 * answer, done once), and can be offline, signed out, or lose a response after doing the work.
 */
function fakeServer() {
  const done: Array<{ operation: string; key: string; input: unknown }> = [];
  const store = new Map<string, unknown>();
  const s = {
    offline: false,
    signedOut: false,
    loseNext: 0,
    refuse: new Map<string, ProblemDetails & { status: number }>(),
    media: 0,
    uploads: new Map<string, number>(),
    done,
    client: null as unknown as LugsyClient,
  };
  const answer = (operation: string, input: { params?: Record<string, string>; body?: Record<string, unknown> }): unknown => {
    if (operation === 'createMedia') {
      s.media += 1;
      const id = `media-${s.media}`;
      return { media: { id }, upload: { url: `https://upload.test/${id}`, headers: { 'content-type': 'image/jpeg' }, expiresAt: '2026-12-14T15:15:00Z' } };
    }
    if (operation === 'completeMedia' && !s.uploads.has(input.params?.mediaId ?? '')) {
      throw new LugsyApiError(409, { type: 'about:blank', title: 'Not uploaded', status: 409, code: 'job.media_not_uploaded' } as ProblemDetails);
    }
    return { ok: true, operation };
  };
  s.client = {
    withOrg: () => s.client,
    call: (async (operation: string, input: { idempotencyKey?: string; params?: Record<string, string>; body?: Record<string, unknown> }) => {
      if (s.offline) throw new TypeError('Failed to fetch');
      if (s.signedOut) throw new LugsyApiError(401, null);
      const refusal = s.refuse.get(operation);
      if (refusal) throw new LugsyApiError(refusal.status, refusal);
      const key = input.idempotencyKey ?? '';
      if (!store.has(key)) {
        store.set(key, answer(operation, input));
        done.push({ operation, key, input });
      }
      if (s.loseNext > 0) {
        s.loseNext -= 1;
        throw new TypeError('connection dropped after the server did the work');
      }
      return store.get(key);
    }) as LugsyClient['call'],
  };
  const upload: Uploader = async (url) => {
    if (s.offline) throw new TypeError('Failed to fetch');
    const id = url.split('/').pop() ?? '';
    if (url.includes('expired')) return { status: 403 };
    s.uploads.set(id, (s.uploads.get(id) ?? 0) + 1);
    return { status: 200 };
  };
  return { s, upload };
}

const at = '2026-12-14T15:00:00Z';

function setup(persistence = memoryPersistence()) {
  const { s, upload } = fakeServer();
  const blobs = memoryBlobs();
  let n = 0;
  const outbox = new Outbox({ client: s.client, persistence, blobs, upload, newId: () => `id-${(n += 1)}`, now: () => new Date(at) });
  return { s, outbox, blobs, persistence, upload };
}

describe('the outbox', () => {
  it('sends queued actions in order, each with the key it was given when queued', async () => {
    const { s, outbox } = setup();
    await outbox.open();
    const a = await outbox.call('recordProgress', { params: { jobId: 'j1' }, body: { to: 'en_route', at } }, { label: 'On the way', jobId: 'j1' });
    const b = await outbox.call('recordProgress', { params: { jobId: 'j1' }, body: { to: 'on_site', at } }, { label: 'On site', jobId: 'j1' });
    expect(await outbox.sync()).toEqual({ sent: 2, failed: 0, stoppedBy: null, remaining: 0 });
    expect(s.done.map((d) => [d.operation, d.key])).toEqual([['recordProgress', a.key], ['recordProgress', b.key]]);
  });

  it('stops when offline, keeps the order, and resumes later without doing anything twice', async () => {
    const { s, outbox } = setup();
    await outbox.open();
    for (const to of ['en_route', 'on_site', 'installed'] as const) await outbox.call('recordProgress', { params: { jobId: 'j1' }, body: { to, at } }, { label: to });
    s.loseNext = 1; // the first is done but its answer is lost
    expect(await outbox.sync()).toMatchObject({ sent: 0, stoppedBy: 'offline', remaining: 3 });
    s.offline = true;
    expect(await outbox.sync()).toMatchObject({ sent: 0, stoppedBy: 'offline', remaining: 3 });
    s.offline = false;
    expect(await outbox.sync()).toEqual({ sent: 3, failed: 0, stoppedBy: null, remaining: 0 });
    expect(s.done.map((d) => (d.input as { body: { to: string } }).body.to)).toEqual(['en_route', 'on_site', 'installed']);
  });

  it('sets a refused action aside for the technician and carries on; stops when signed out', async () => {
    const { s, outbox } = setup();
    await outbox.open();
    await outbox.call('recordStep', { params: { jobId: 'j1', stepKey: 'torque_lugs' }, body: { at, value: 20 } }, { label: 'Torque', jobId: 'j1' });
    await outbox.call('recordProgress', { params: { jobId: 'j1' }, body: { to: 'installed', at } }, { label: 'Installed', jobId: 'j1' });
    s.refuse.set('recordStep', { type: 'about:blank', title: 'That value is outside the allowed range', status: 422, code: 'job.step_out_of_range', detail: 'Expected 50–200 ft_lb.' } as ProblemDetails & { status: number });
    expect(await outbox.sync()).toEqual({ sent: 1, failed: 1, stoppedBy: null, remaining: 0 });
    expect(outbox.snapshot().failed).toEqual([expect.objectContaining({ status: 422, code: 'job.step_out_of_range', detail: 'Expected 50–200 ft_lb.' })]);
    await outbox.dismiss(outbox.snapshot().failed[0]!.action.id);
    expect(outbox.snapshot().failed).toEqual([]);

    await outbox.call('recordProgress', { params: { jobId: 'j2' }, body: { to: 'en_route', at } }, { label: 'On the way' });
    s.signedOut = true;
    expect(await outbox.sync()).toMatchObject({ stoppedBy: 'signed_out', remaining: 1 });
  });

  it('runs one sync at a time', async () => {
    const { s, outbox } = setup();
    await outbox.open();
    await outbox.call('recordProgress', { params: { jobId: 'j1' }, body: { to: 'en_route', at } }, { label: 'On the way' });
    const [r1, r2] = await Promise.all([outbox.sync(), outbox.sync()]);
    expect(r1).toBe(r2);
    expect(s.done).toHaveLength(1);
  });

  it('survives an app restart: a new outbox picks up the saved queue and its keys', async () => {
    const persistence = memoryPersistence();
    const first = setup(persistence);
    await first.outbox.open();
    const queued = await first.outbox.call('recordProgress', { params: { jobId: 'j1' }, body: { to: 'en_route', at } }, { label: 'On the way' });
    const second = setup(persistence);
    await second.outbox.open();
    expect(second.outbox.snapshot().queue).toHaveLength(1);
    await second.outbox.sync();
    expect(second.s.done.map((d) => d.key)).toEqual([queued.key]);
  });
});

describe('photos', () => {
  const file = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });

  it('open an upload, send the file, confirm it and record the step; the file leaves the phone after', async () => {
    const { s, outbox, blobs } = setup();
    await outbox.open();
    await outbox.photo({ jobId: 'j1', mediaKind: 'before', file, contentType: 'image/jpeg', takenAt: at, step: { key: 'photo_before', at }, label: 'Before photo' });
    expect(blobs.size()).toBe(1);
    expect(await outbox.sync()).toEqual({ sent: 1, failed: 0, stoppedBy: null, remaining: 0 });
    expect(s.done.map((d) => d.operation)).toEqual(['createMedia', 'completeMedia', 'recordStep']);
    expect((s.done[2]!.input as { body: { mediaId: string } }).body.mediaId).toBe('media-1');
    expect(blobs.size()).toBe(0);
  });

  it('resume where they stopped: a lost connection mid-way never opens a second upload', async () => {
    const { s, outbox } = setup();
    await outbox.open();
    await outbox.photo({ jobId: 'j1', mediaKind: 'signature', file, contentType: 'image/jpeg', takenAt: at, step: { key: 'customer_signature', at }, label: 'Signature' });
    s.loseNext = 2; // create is done but answered late twice (the key store repeats the same media)
    await outbox.sync();
    await outbox.sync();
    expect(await outbox.sync()).toMatchObject({ sent: 1, stoppedBy: null });
    expect(s.done.filter((d) => d.operation === 'createMedia')).toHaveLength(1);
    expect(s.uploads.get('media-1')).toBe(1);
  });

  it('get a fresh upload link under a new key when the old one is refused', async () => {
    const { s, outbox, persistence } = setup();
    await outbox.open();
    await outbox.photo({ jobId: 'j1', mediaKind: 'after', file, contentType: 'image/jpeg', takenAt: at, step: null, label: 'After photo' });
    // Pretend an earlier sync got a link that has since expired.
    const state = persistence.current()!;
    const saved = state.queue[0] as QueuedPhoto;
    saved.mediaId = 'media-old';
    saved.upload = { url: 'https://upload.test/expired', headers: {}, expiresAt: at };
    const restarted = new Outbox({ client: s.client, persistence, blobs: memoryBlobs(), upload: async () => ({ status: 200 }), now: () => new Date(at) });
    await restarted.open();
    // The blob store of the new instance is empty: the photo is reported, not lost silently.
    expect(await restarted.sync()).toMatchObject({ failed: 1 });
    expect(restarted.snapshot().failed[0]).toMatchObject({ code: 'field.photo_missing' });

    const { s: s2, outbox: fresh } = setup();
    await fresh.open();
    await fresh.photo({ jobId: 'j1', mediaKind: 'after', file, contentType: 'image/jpeg', takenAt: at, step: null, label: 'After photo' });
    const action = fresh.snapshot().queue[0] as QueuedPhoto;
    action.mediaId = 'media-old';
    action.upload = { url: 'https://upload.test/expired', headers: {}, expiresAt: at };
    expect(await fresh.sync()).toMatchObject({ sent: 1, stoppedBy: null });
    const creates = s2.done.filter((d) => d.operation === 'createMedia');
    expect(creates.map((c) => c.key)).toEqual([`${action.keyBase}-create-1`]);
  });
});
