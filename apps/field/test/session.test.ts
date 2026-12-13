import { afterEach, describe, expect, it } from 'vitest';
import { memoryBlobs, memoryPersistence } from '@lugsy/field-client';
import { createDemoServer } from '../src/data/demo-server';
import { FieldSession } from '../src/data/session';
import type { PhoneStorage } from '../src/lib/idb';

const today = '2026-12-14';

function memoryStorage(): PhoneStorage & { destroyed: boolean } {
  const cache = new Map<string, unknown>();
  const s = {
    destroyed: false,
    outbox: memoryPersistence(),
    blobs: memoryBlobs(),
    cacheGet: async <T,>(k: string) => (cache.get(k) as T) ?? null,
    cacheSet: async (k: string, v: unknown) => void cache.set(k, structuredClone(v)),
    destroy: async () => {
      s.destroyed = true;
      cache.clear();
    },
  };
  return s;
}

let session: FieldSession | null = null;
afterEach(() => session?.stopAll());

async function start() {
  const demo = createDemoServer({ today, timeZone: 'America/New_York', latency: 0 });
  const storage = memoryStorage();
  const me = await demo.client.call('getMe', {});
  let signedOut = false;
  session = new FieldSession({ mode: 'demo', client: demo.client, storage, upload: demo.upload, me, orgId: me.organizations[0]!.id, today: () => today, onSignedOut: () => void (signedOut = true), setDemoOffline: demo.setOffline });
  await session.start();
  return { s: session, demo, storage, signedOut: () => signedOut };
}

const png = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });

describe('the technician session', () => {
  it('loads the day, its checklists and customer details', async () => {
    const { s } = await start();
    const day = s.day()!;
    expect(day.stops).toHaveLength(5);
    expect(s.getState().sites[day.stops[0]!.jobId]?.customer.name).toBe('Maria Lopez');
    expect(s.checklist(day.stops[0]!.jobId)?.missing).toHaveLength(6);
  });

  it('does a whole job with no signal, then sends it all in order when signal returns', async () => {
    const { s } = await start();
    const jobId = s.day()!.stops[0]!.jobId;
    await s.clockIn();
    s.setDemoOffline(true);

    expect(await s.advance(jobId)).toEqual({ ok: true });
    expect(await s.advance(jobId)).toEqual({ ok: true });
    expect(s.jobStatus(jobId)).toBe('on_site');

    const items = () => s.checklist(jobId)!.items;
    const by = (key: string) => items().find((i) => i.key === key)!;
    // Completing before the checklist is done is refused on the phone, with no request queued.
    const before = s.getState().outbox.queue.length;
    expect(await s.advance(jobId)).toMatchObject({ ok: false });
    expect(s.getState().outbox.queue).toHaveLength(before);
    // Out-of-range values are refused on the phone too.
    expect(await s.measureStep(jobId, by('torque_lugs'), 20)).toMatchObject({ ok: false });

    await s.photoStep(jobId, by('photo_before'), png(), 'image/png');
    await s.confirmStep(jobId, by('inspect_wheels'));
    await s.measureStep(jobId, by('torque_lugs'), 95);
    await s.measureStep(jobId, by('pressure_set'), 35);
    await s.photoStep(jobId, by('photo_after'), png(), 'image/png');
    await s.photoStep(jobId, by('customer_signature'), png(), 'image/png');
    expect(s.checklist(jobId)!.complete).toBe(true);
    expect(await s.advance(jobId)).toEqual({ ok: true });
    expect(s.jobStatus(jobId)).toBe('installed');
    expect(s.day()!.stops[0]!.status).toBe('installed');
    expect(s.getState().outbox.queue.length).toBeGreaterThan(8);

    s.setDemoOffline(false);
    await s.syncNow();
    expect(s.getState().outbox).toEqual({ queue: [], failed: [] });
    // The server copy now agrees with what the phone showed.
    expect(s.getState().day!.stops[0]!.status).toBe('installed');
    expect(s.getState().day!.shift!.clockInAt).not.toBeNull();
    expect(s.getState().checklists[jobId]!.complete).toBe(true);
  });

  it('shows a refused step in the failed list and keeps sending the rest', async () => {
    const { s } = await start();
    const [first, second] = s.day()!.stops;
    // A step recorded before arriving: the server refuses it (steps are recorded on site).
    await s.confirmStep(first!.jobId, s.checklist(first!.jobId)!.items.find((i) => i.key === 'inspect_wheels')!);
    await s.advance(second!.jobId);
    await s.syncNow();
    expect(s.getState().outbox.failed).toEqual([expect.objectContaining({ code: 'job.not_on_site' })]);
    expect(s.getState().day!.stops[1]!.status).toBe('en_route');
  });

  it('will not sign out over unsent work unless told to, and then clears the phone', async () => {
    const { s, demo, storage, signedOut } = await start();
    demo.setOffline(true);
    await s.advance(s.day()!.stops[0]!.jobId);
    expect(await s.signOut()).toEqual({ ok: false, waiting: 1 });
    expect(await s.signOut(true)).toEqual({ ok: true });
    expect(storage.destroyed).toBe(true);
    expect(signedOut()).toBe(true);
  });

  it('opens from the phone copy when there is no signal at start', async () => {
    const demo = createDemoServer({ today, timeZone: 'America/New_York', latency: 0 });
    const storage = memoryStorage();
    const me = await demo.client.call('getMe', {});
    const deps = { mode: 'demo' as const, client: demo.client, storage, upload: demo.upload, me, orgId: me.organizations[0]!.id, today: () => today, onSignedOut: () => undefined };
    const first = new FieldSession(deps);
    await first.start();
    first.stopAll();
    demo.setOffline(true);
    session = new FieldSession(deps);
    await session.start();
    expect(session.day()!.stops).toHaveLength(5);
    expect(session.notice()).toMatch(/No signal/);
  });

  /** Drives a stop through arrival and the whole checklist to installed, with signal. */
  async function install(s: FieldSession, jobId: string) {
    await s.advance(jobId);
    await s.advance(jobId);
    const by = (key: string) => s.checklist(jobId)!.items.find((i) => i.key === key)!;
    await s.photoStep(jobId, by('photo_before'), png(), 'image/png');
    await s.confirmStep(jobId, by('inspect_wheels'));
    await s.measureStep(jobId, by('torque_lugs'), 95);
    await s.measureStep(jobId, by('pressure_set'), 35);
    await s.photoStep(jobId, by('photo_after'), png(), 'image/png');
    await s.photoStep(jobId, by('customer_signature'), png(), 'image/png');
    expect(await s.advance(jobId)).toEqual({ ok: true });
  }

  it('takes payment on site once the install has sent, and a declined card can be tried again', async () => {
    const { s, demo } = await start();
    await s.clockIn();
    const jobId = s.day()!.stops[1]!.jobId; // booked by phone: no saved card
    demo.setOffline(true);
    await install(s, jobId);
    // Payment waits for "Job complete" to reach the server.
    expect(s.jobSynced(jobId)).toBe(false);
    demo.setOffline(false);
    await s.syncNow();
    expect(s.jobSynced(jobId)).toBe(true);
    expect(await s.payments(jobId)).toEqual([]);

    const started = await s.startPayment(jobId);
    expect(started).toMatchObject({ publicKey: null, account: null, payment: { status: 'pending', savedCard: false, provider: 'test' } });
    expect((await s.startPayment(jobId)).payment.id).toBe(started.payment.id); // asking again: the same payment
    expect(await s.finishTestPayment(jobId, 'declined')).toMatchObject({ status: 'pending', failureCode: 'card_declined' });
    expect(await s.finishTestPayment(jobId, 'succeeded')).toMatchObject({ status: 'captured', failureCode: null });
    await s.refresh();
    expect(s.jobStatus(jobId)).toBe('paid');
  });

  it('charges the card saved at booking without the technician doing anything', async () => {
    const { s } = await start();
    await s.clockIn();
    const jobId = s.day()!.stops[0]!.jobId; // booked online with a saved card
    await install(s, jobId);
    await s.syncNow();
    expect(await s.payments(jobId)).toMatchObject([{ status: 'pending', savedCard: true, failureCode: null }]);
  });

  it('clocks out, offline too, but not before the clock-in itself has sent', async () => {
    const { s, demo } = await start();
    demo.setOffline(true);
    await s.clockIn();
    expect(s.clockedIn()).toBe(true);
    expect(await s.clockOut()).toMatchObject({ ok: false });
    demo.setOffline(false);
    await s.syncNow();
    demo.setOffline(true);
    expect(await s.clockOut()).toEqual({ ok: true });
    expect([s.clockedIn(), s.clockedOut()]).toEqual([false, true]);
    expect(await s.clockOut()).toMatchObject({ ok: false });
    demo.setOffline(false);
    await s.syncNow();
    expect(s.getState().outbox).toEqual({ queue: [], failed: [] });
    expect(s.getState().day!.shift!.clockOutAt).not.toBeNull();
    expect(s.clockedOut()).toBe(true);
  });
});
