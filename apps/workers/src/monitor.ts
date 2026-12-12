import type { Backlog, WorkerDb } from '@lugsy/core';
import { meter } from './telemetry';

export interface Health extends Backlog {
  /** Seconds since the relay last finished a pass; tells a stuck relay from an idle one. */
  secondsSinceRelayPass: number;
}

/**
 * Watches the outbox so a stalled relay or a growing dead-letter pile is visible: four gauges for
 * dashboards and alerts, plus a log warning when the oldest event crosses the threshold or new
 * dead letters appear (once per change, not every check).
 */
export function createMonitor(db: WorkerDb, options: { now: () => number; warnOldestSeconds: number; warn: (message: string) => void }) {
  const state: Health = { pending: 0, oldestSeconds: 0, deadLetters: 0, secondsSinceRelayPass: 0 };
  let lastPassAt = options.now();
  let behind = false;
  let knownDeadLetters: number | null = null;

  meter.createObservableGauge('lugsy.outbox.pending', { description: 'Events waiting in the outbox' }).addCallback((r) => r.observe(state.pending));
  meter
    .createObservableGauge('lugsy.outbox.oldest_age', { description: 'Age of the oldest undelivered event', unit: 's' })
    .addCallback((r) => r.observe(state.oldestSeconds));
  meter.createObservableGauge('lugsy.outbox.dead_letters', { description: 'Events in core.outbox_dead' }).addCallback((r) => r.observe(state.deadLetters));
  meter
    .createObservableGauge('lugsy.relay.since_last_pass', { description: 'Time since the relay last completed a pass', unit: 's' })
    .addCallback((r) => r.observe(state.secondsSinceRelayPass));

  return {
    recordRelayPass(): void {
      lastPassAt = options.now();
    },
    async check(): Promise<Health> {
      Object.assign(state, await db.backlog(), { secondsSinceRelayPass: Math.round((options.now() - lastPassAt) / 1000) });
      const nowBehind = state.oldestSeconds > options.warnOldestSeconds;
      if (nowBehind && !behind) options.warn(`[monitor] event delivery is behind: ${state.pending} waiting, oldest ${state.oldestSeconds}s`);
      if (!nowBehind && behind) options.warn(`[monitor] event delivery caught up (${state.pending} waiting)`);
      behind = nowBehind;
      if (knownDeadLetters !== null && state.deadLetters > knownDeadLetters) {
        options.warn(`[monitor] ${state.deadLetters - knownDeadLetters} new dead-lettered event(s); ${state.deadLetters} in core.outbox_dead`);
      }
      knownDeadLetters = state.deadLetters;
      return { ...state };
    },
  };
}
