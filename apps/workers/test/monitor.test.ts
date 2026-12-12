import { describe, expect, it } from 'vitest';
import type { Backlog, WorkerDb } from '@lugsy/core';
import { createMonitor } from '../src/monitor';

function setup() {
  let backlog: Backlog = { pending: 0, oldestSeconds: 0, deadLetters: 0 };
  const clock = { now: 0 };
  const warnings: string[] = [];
  const db = { backlog: async () => backlog } as unknown as WorkerDb;
  const monitor = createMonitor(db, { now: () => clock.now, warnOldestSeconds: 300, warn: (m) => warnings.push(m) });
  return { monitor, clock, warnings, set: (b: Backlog) => (backlog = b) };
}

describe('outbox monitor', () => {
  it('warns once when delivery falls behind and once when it catches up', async () => {
    const t = setup();
    t.set({ pending: 40, oldestSeconds: 400, deadLetters: 0 });
    await t.monitor.check();
    await t.monitor.check();
    t.set({ pending: 1, oldestSeconds: 2, deadLetters: 0 });
    await t.monitor.check();
    expect(t.warnings).toEqual(['[monitor] event delivery is behind: 40 waiting, oldest 400s', '[monitor] event delivery caught up (1 waiting)']);
  });

  it('warns about new dead letters, not the ones already there at start-up', async () => {
    const t = setup();
    t.set({ pending: 0, oldestSeconds: 0, deadLetters: 3 });
    await t.monitor.check();
    t.set({ pending: 0, oldestSeconds: 0, deadLetters: 5 });
    await t.monitor.check();
    expect(t.warnings).toEqual(['[monitor] 2 new dead-lettered event(s); 5 in core.outbox_dead']);
  });

  it('reports how long ago the relay last finished a pass', async () => {
    const t = setup();
    t.clock.now = 90_000;
    expect((await t.monitor.check()).secondsSinceRelayPass).toBe(90);
    t.monitor.recordRelayPass();
    expect((await t.monitor.check()).secondsSinceRelayPass).toBe(0);
  });
});
