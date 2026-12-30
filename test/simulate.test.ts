import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseTopology } from '../src/core/parse.js';
import { simulate } from '../src/core/simulate.js';
import { verdict } from '../src/core/verdict.js';
import { Rng } from '../src/core/rng.js';
import { EventHeap } from '../src/core/heap.js';

const load = (p: string) => parseTopology(readFileSync(p, 'utf8'));

describe('Rng', () => {
  it('is deterministic for a seed', () => {
    const a = new Rng(1);
    const b = new Rng(1);
    expect([a.next(), a.next(), a.next()]).toEqual([b.next(), b.next(), b.next()]);
  });
  it('produces values in range', () => {
    const r = new Rng(9);
    for (let i = 0; i < 1000; i++) {
      const v = r.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe('EventHeap', () => {
  it('pops in time order and keeps insertion order for ties', () => {
    const h = new EventHeap<{ time: number; seq: number }>();
    h.push({ time: 5, seq: 0 });
    h.push({ time: 1, seq: 1 });
    h.push({ time: 5, seq: 2 });
    h.push({ time: 3, seq: 3 });
    expect([h.pop()!.seq, h.pop()!.seq, h.pop()!.seq, h.pop()!.seq]).toEqual([1, 3, 0, 2]);
    expect(h.pop()).toBeUndefined();
  });
});

describe('simulate', () => {
  it('is deterministic for the same seed', () => {
    const t = load('examples/checkout.yaml');
    const a = simulate(t);
    const b = simulate(t);
    expect(a.client.success).toBe(b.client.success);
    expect(a.client.p99).toBe(b.client.p99);
    expect(a.amplification).toBe(b.amplification);
  });

  it('changes results when the seed changes', () => {
    const t = load('examples/checkout.yaml');
    const a = simulate(t, { seed: 1 });
    const b = simulate(t, { seed: 2 });
    expect(a.client.requests).not.toBe(b.client.requests);
  });

  it('serves a healthy system with near-perfect success', () => {
    const t = parseTopology(`
client: { rps: 50, call: { to: a, timeout: 1s } }
services:
  a: { concurrency: 20, latency: 20ms }
simulation: { duration: 20s, seed: 3 }
`);
    const r = simulate(t);
    expect(r.client.success).toBeGreaterThan(0.99);
    expect(r.client.p99).toBeLessThan(200);
    expect(r.amplification).toBeCloseTo(1, 1);
  });

  it('queues and times out when demand exceeds capacity', () => {
    const t = parseTopology(`
client: { rps: 400, call: { to: a, timeout: 100ms } }
services:
  a: { concurrency: 2, queue: 10, latency: 20ms }
simulation: { duration: 10s, seed: 4 }
`);
    const r = simulate(t);
    expect(r.client.success).toBeLessThan(0.5);
    expect(r.services[0]!.rejected).toBeGreaterThan(0);
  });

  it('shows the unhardened checkout failing to recover', () => {
    const t = load('examples/checkout.yaml');
    const v = verdict(t, simulate(t));
    expect(v.baselineSuccess).toBeGreaterThan(0.9);
    expect(['metastable', 'collapsed']).toContain(v.kind);
  });

  it('shows the hardened checkout recovering', () => {
    const t = load('examples/checkout-hardened.yaml');
    const v = verdict(t, simulate(t));
    expect(v.recoverySuccess).toBeGreaterThan(0.9);
    expect(['healthy', 'degraded']).toContain(v.kind);
  });

  it('counts retries as amplification', () => {
    const t = parseTopology(`
client: { rps: 100, call: { to: a, timeout: 30ms, retries: 2, backoff: 5ms } }
services:
  a: { concurrency: 4, queue: 200, latency: 25ms }
simulation: { duration: 10s, seed: 5 }
`);
    const r = simulate(t);
    expect(r.services[0]!.amplification).toBeGreaterThan(1.2);
  });

  it('drops expired work when asked to', () => {
    const base = `
client: { rps: 300, call: { to: a, timeout: 60ms } }
services:
  a: { concurrency: 2, queue: 500, latency: 20ms, dropExpired: DROP }
simulation: { duration: 10s, seed: 6 }
`;
    const withDrop = simulate(parseTopology(base.replace('DROP', 'true')));
    const without = simulate(parseTopology(base.replace('DROP', 'false')));
    expect(withDrop.services[0]!.shed).toBeGreaterThan(0);
    expect(without.services[0]!.shed).toBe(0);
  });
});
