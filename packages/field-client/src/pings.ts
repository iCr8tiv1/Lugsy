import type { Outbox } from './outbox';

export interface PingPoint {
  at: string;
  lat: number;
  lng: number;
  speedMps?: number;
  headingDeg?: number;
  accuracyM?: number;
}

/**
 * Collects GPS points and hands them to the outbox in batches, so a day of driving is a few dozen
 * requests rather than thousands. Points too inaccurate to use, or too close in time to the last one
 * kept, are dropped here; the server applies the same rules again (ADR 0026).
 */
export class PingBuffer {
  private points: PingPoint[] = [];
  private lastAt = 0;

  constructor(
    private readonly outbox: Pick<Outbox, 'call'>,
    private readonly o: { minGapMs?: number; maxAccuracyM?: number; batchSize?: number } = {},
  ) {}

  /** Adds a point; returns true when it was kept. */
  add(p: PingPoint): boolean {
    const t = Date.parse(p.at);
    if (!Number.isFinite(t)) return false;
    if (p.accuracyM !== undefined && p.accuracyM > (this.o.maxAccuracyM ?? 200)) return false;
    if (t - this.lastAt < (this.o.minGapMs ?? 10_000)) return false;
    this.lastAt = t;
    this.points.push(clean(p));
    return true;
  }

  get size(): number {
    return this.points.length;
  }

  /** Queues what has been collected as one or more batches of at most 500 points. */
  async flush(): Promise<number> {
    const size = Math.min(this.o.batchSize ?? 500, 500);
    let queued = 0;
    while (this.points.length > 0) {
      const batch = this.points.splice(0, size);
      await this.outbox.call('sendPings', { body: { points: batch } }, { label: `${batch.length} location points` });
      queued += batch.length;
    }
    return queued;
  }
}

function clean(p: PingPoint): PingPoint {
  const out: PingPoint = { at: p.at, lat: p.lat, lng: p.lng };
  if (p.speedMps !== undefined && p.speedMps >= 0 && p.speedMps <= 100) out.speedMps = p.speedMps;
  if (p.headingDeg !== undefined && p.headingDeg >= 0 && p.headingDeg <= 360) out.headingDeg = p.headingDeg;
  if (p.accuracyM !== undefined && p.accuracyM >= 0) out.accuracyM = p.accuracyM;
  return out;
}
