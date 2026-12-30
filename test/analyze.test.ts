import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/core/analyze.js';
import { parseTopology } from '../src/core/parse.js';

const load = (p: string) => parseTopology(readFileSync(p, 'utf8'));

describe('analyze', () => {
  it('flags missing retry budgets, backoff jitter and amplification', () => {
    const a = analyze(load('examples/checkout.yaml'));
    const ids = a.findings.map((f) => f.id);
    expect(ids).toContain('no-retry-budget');
    expect(ids).toContain('low-jitter');
    expect(a.amplification).toBeGreaterThan(8);
    expect(ids).toContain('amplification');
  });

  it('clears the retry findings once the topology is hardened', () => {
    const a = analyze(load('examples/checkout-hardened.yaml'));
    const ids = a.findings.map((f) => f.id);
    expect(ids).not.toContain('no-retry-budget');
    expect(ids).not.toContain('low-jitter');
    expect(ids).not.toContain('no-backoff');
  });

  it('computes utilization from offered load', () => {
    const t = parseTopology(`
client: { rps: 100, call: { to: a, timeout: 1s } }
services:
  a: { concurrency: 10, latency: 50ms }
`);
    const a = analyze(t);
    // 100 req/s * 50ms = 5 concurrent slots out of 10.
    expect(a.services[0]!.utilization).toBeCloseTo(0.5, 5);
  });

  it('detects a timeout that is shorter than the callee latency', () => {
    const t = parseTopology(`
client: { rps: 10, call: { to: a, timeout: 5ms } }
services:
  a: { concurrency: 10, latency: 50ms }
`);
    expect(analyze(t).findings.map((f) => f.id)).toContain('timeout-too-tight');
  });

  it('propagates fan-out into downstream request rates', () => {
    const a = analyze(load('examples/read-fanout.yaml'));
    const shard = a.services.find((s) => s.name === 'shard')!;
    // 40 req/s, and the client retries once, so originals reaching feed are 40.
    expect(shard.rps).toBeCloseTo(40 * 8, 5);
  });

  it('sorts findings with errors first', () => {
    const a = analyze(load('examples/checkout.yaml'));
    const rank = { error: 0, warning: 1, info: 2 } as const;
    const ranks = a.findings.map((f) => rank[f.severity]);
    expect([...ranks].sort((x, y) => x - y)).toEqual(ranks);
  });
});
