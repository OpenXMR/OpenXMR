// Devnet-only tooling (GPL-3.0-or-later).
import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../../src/queue.js';

describe('SerialQueue', () => {
  it('runs jobs one at a time, in order, even when one fails', async () => {
    const q = new SerialQueue();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const job = (name: string, ms: number, fail = false) => () =>
      (async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        events.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        events.push(`end ${name}`);
        active--;
        if (fail) throw new Error(name);
        return name;
      })();
    const results = await Promise.allSettled([q.run(job('a', 20)), q.run(job('b', 1, true)), q.run(job('c', 1))]);
    expect(maxActive).toBe(1);
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(q.size).toBe(0);
  });
});
