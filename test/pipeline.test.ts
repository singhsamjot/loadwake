import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseTopology } from '../src/core/parse.js';
import { remediate } from '../src/core/remediate.js';
import { sweep } from '../src/core/sweep.js';
import { run } from '../src/index.js';
import { main } from '../src/cli/main.js';

const load = (p: string) => parseTopology(readFileSync(p, 'utf8'));

describe('sweep', () => {
  it('finds a tipping point as load rises', () => {
    const t = parseTopology(`
client: { rps: 50, call: { to: a, timeout: 200ms } }
services:
  a: { concurrency: 4, queue: 40, latency: 20ms }
simulation: { duration: 10s, seed: 8 }
`);
    const s = sweep(t, { from: 10, to: 400, steps: 5 });
    expect(s.points).toHaveLength(5);
    expect(s.points[0]!.success).toBeGreaterThan(s.points[4]!.success);
    expect(s.tippingRps).not.toBeNull();
    expect(s.safeRps).toBeLessThan(s.tippingRps!);
  });
});

describe('remediate', () => {
  it('ranks fixes and finds at least one that helps the checkout', () => {
    const rep = remediate(load('examples/checkout.yaml'));
    expect(rep.results.length).toBeGreaterThan(3);
    expect(['metastable', 'collapsed']).toContain(rep.baseline.verdict);
    const bestRecovery = Math.max(...rep.results.map((r) => r.recoverySuccess));
    expect(bestRecovery).toBeGreaterThan(rep.baseline.recoverySuccess);
  });
});

describe('run', () => {
  it('returns analysis, simulation and verdict together', () => {
    const r = run(load('examples/read-fanout.yaml'));
    expect(r.topology).toBe('read-fanout');
    expect(r.analysis.services.length).toBe(2);
    expect(r.simulation.timeline.length).toBeGreaterThan(10);
    expect(r.verdict.summary.length).toBeGreaterThan(10);
  });
});

describe('cli', () => {
  beforeAll(() => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterAll(() => vi.restoreAllMocks());

  it('prints help and version', () => {
    expect(main(['--help'])).toBe(0);
    expect(main(['--version'])).toBe(0);
  });

  it('exits 2 on a missing file', () => {
    expect(main(['check', 'does-not-exist.yaml'])).toBe(2);
  });

  it('exits 2 on an unknown option', () => {
    expect(main(['check', '--nope'])).toBe(2);
  });

  it('fails the policy for the unhardened checkout', () => {
    expect(main(['check', 'examples/checkout.yaml', '--no-color'])).toBe(1);
  });

  it('passes the policy for the hardened checkout', () => {
    expect(main(['check', 'examples/checkout-hardened.yaml', '--no-color'])).toBe(0);
  });

  it('emits JSON for simulate', () => {
    expect(main(['simulate', 'examples/checkout-hardened.yaml', '--json'])).toBe(0);
  });

  it('formats a topology', () => {
    expect(main(['fmt', 'examples/read-fanout.yaml'])).toBe(0);
  });
});
