import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { analyze, applyFix, normalize, parseTopology, remediate, serializeTopology, simulate, sweep, verdict } from '../src/index.js';

const one = (call: object, svc: object = {}, extra: object = {}) =>
  normalize({
    client: { rps: 100, call: { to: 'a', timeout: 1000, ...call } },
    services: { a: { concurrency: 100, latency: 20, ...svc } },
    simulation: { duration: 20_000, seed: 1 },
    ...extra,
  });

describe('retry policy', () => {
  it('retries transient errors', () => {
    const r = simulate(one({ retries: 2, backoff: 10 }, { errorRate: 0.3 }));
    expect(r.client.success).toBeGreaterThan(0.95); // 1 - 0.3^3
  });

  it('caps retry volume with a budget', () => {
    const r = simulate(one({ retries: 5, retryBudget: 0.1 }, { errorRate: 1 }));
    expect(r.services[0]!.amplification).toBeLessThan(1.2);
  });

  it('forbids retries with a zero budget', () => {
    expect(simulate(one({ retries: 5, retryBudget: 0 }, { errorRate: 1 })).services[0]!.retries).toBe(0);
  });

  it('stops sending traffic when the breaker opens', () => {
    const r = simulate(one({ breaker: true }, { errorRate: 1 }));
    expect(r.services[0]!.attempts).toBeLessThan(100);
    expect(r.client.outcomes.rejected).toBeGreaterThan(r.client.requests * 0.9);
  });

  it('closes the breaker again after recovery', () => {
    const t = one({ breaker: true }, {}, { simulation: { duration: 30_000, faults: [{ service: 'a', start: 5000, duration: 5000, errorRate: 1 }] } });
    expect(verdict(t, simulate(t)).kind).toBe('degraded');
  });
});

describe('graph semantics', () => {
  const graph = (mode: string, optional = false, errorRate = 0) =>
    normalize({
      client: { rps: 20, call: { to: 'a', timeout: 5000 } },
      services: {
        a: { latency: 10, variability: 0, mode, calls: [{ to: 'b', optional }, { to: 'c' }] },
        b: { latency: 100, variability: 0, errorRate },
        c: { latency: 50, variability: 0 },
      },
      simulation: { duration: 10_000 },
    });

  it('sums sequential and overlaps parallel calls', () => {
    expect(simulate(graph('sequential')).client.p50).toBeCloseTo(160, 0);
    expect(simulate(graph('parallel')).client.p50).toBeCloseTo(110, 0);
  });

  it('tolerates failure of optional calls only', () => {
    expect(simulate(graph('sequential', true, 1)).client.success).toBe(1);
    expect(simulate(graph('sequential', false, 1)).client.success).toBe(0);
  });

  it('compounds amplification across layers and honours budgets', () => {
    const t = graph('sequential');
    t.client.call.retries = 2;
    t.services.a!.calls[0]!.retries = 3;
    expect(analyze(t).amplification).toBeCloseTo(12);
    t.client.call.retryBudget = 0.1;
    t.services.a!.calls[0]!.retryBudget = 0.1;
    expect(analyze(t).amplification).toBeCloseTo(1.21);
  });
});

describe('faults and verdicts', () => {
  it('keeps overlapping faults independent', () => {
    const t = one({}, {}, {
      simulation: {
        duration: 20_000,
        faults: [
          { service: 'a', start: 4000, duration: 10_000, errorRate: 1 },
          { service: 'a', start: 5000, duration: 1000, latency: 2 },
        ],
      },
    });
    const r = simulate(t);
    expect(r.timeline.find((b) => b.t >= 10_000)!.success).toBe(0);
  });

  it('applies load spikes', () => {
    const base = simulate(one({})).client.requests;
    const spiked = simulate(one({}, {}, { simulation: { duration: 20_000, seed: 1, faults: [{ start: 5000, duration: 10_000, load: 3 }] } }));
    expect(spiked.client.requests).toBeGreaterThan(base * 1.7);
  });

  it('reports collapse without faults', () => {
    const t = one({}, { errorRate: 0.5 });
    expect(verdict(t, simulate(t)).kind).toBe('collapsed');
  });

  it('rejects an inverted sweep range', () => {
    expect(() => sweep(one({}), { from: 10, to: 5 })).toThrow(RangeError);
  });
});

describe('examples', () => {
  for (const f of readdirSync('examples').filter((x) => x.endsWith('.yaml'))) {
    it(`${f} round-trips`, () => {
      const t = parseTopology(readFileSync(`examples/${f}`, 'utf8'));
      expect(parseTopology(serializeTopology(t))).toEqual(t);
    });
  }

  it('the recommended fix really fixes the checkout', () => {
    const t = parseTopology(readFileSync('examples/checkout.yaml', 'utf8'));
    const rep = remediate(t);
    expect(rep.best).not.toBeNull();
    const fixed = applyFix(t, rep.best!.id);
    expect(verdict(fixed, simulate(fixed)).kind).toBe(rep.best!.verdict);
  });
});

describe('cli', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loadwake-'));
  beforeAll(() => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterAll(() => vi.restoreAllMocks());

  it('rejects invalid numeric options', () => {
    expect(main(['simulate', 'examples/checkout.yaml', '--rps', '-5'])).toBe(2);
    expect(main(['simulate', 'examples/checkout.yaml', '--seed', '1.5'])).toBe(2);
    expect(main(['check'])).toBe(2);
  });

  it('honours failOn: never', () => {
    const t = parseTopology(readFileSync('examples/checkout.yaml', 'utf8'));
    t.policy.failOn = 'never';
    const f = join(dir, 't.yaml');
    writeFileSync(f, serializeTopology(t));
    expect(main(['simulate', f])).toBe(0);
  });

  it('writes the fixed topology and a markdown report', () => {
    const fixed = join(dir, 'fixed.yaml');
    expect(main(['fix', 'examples/checkout.yaml', '--apply', fixed])).toBe(1);
    expect(main(['simulate', fixed])).toBe(0);
    const out = join(dir, 'r.md');
    main(['report', 'examples/read-fanout.yaml', '--out', out]);
    expect(readFileSync(out, 'utf8')).toContain('## Load sweep');
  });

  it('gates on the sweep tipping point', () => {
    expect(main(['sweep', 'examples/checkout.yaml', '--steps', '3', '--from', '20', '--to', '160'])).toBe(1);
  });
});
