import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@lugsy/contracts';
import { idempotent } from '../src/queue';

describe('idempotent consumer', () => {
  it('handles a redelivered event once', async () => {
    const ids = new Set<string>();
    const seen = { has: async (id: string) => ids.has(id), add: async (id: string) => void ids.add(id) };
    let calls = 0;
    const handle = idempotent(seen, async () => void calls++);
    const e = { id: '0193b7c2-5e1a-7c4d-9f2e-6a1b2c3d4e5f' } as EventEnvelope;
    await handle(e);
    await handle(e);
    expect(calls).toBe(1);
  });
});
