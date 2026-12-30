import { describe, expect, it } from 'vitest';
import { parseTopology } from '../src/core/parse.js';
import { simulate } from '../src/core/simulate.js';

describe('simulation time past the last bucket', () => {
  it('finishes when in-flight work outlives the configured duration', () => {
    // A 5s run whose requests can still be queued well past the last bucket.
    const t = parseTopology(`
client: { rps: 200, call: { to: a, timeout: 2s, retries: 2, backoff: 10ms } }
services:
  a: { concurrency: 2, queue: 400, latency: 30ms }
simulation: { duration: 5s, seed: 1 }
`);
    const started = Date.now();
    const r = simulate(t);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.timeline.length).toBeGreaterThan(0);
    expect(r.client.requests).toBeGreaterThan(0);
  });
});
