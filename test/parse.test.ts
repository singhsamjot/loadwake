import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigError, parseDuration, parseTopology, serializeTopology } from '../src/core/parse.js';

const minimal = `
name: t
client:
  rps: 10
  call: { to: a, timeout: 500ms }
services:
  a: { concurrency: 4, latency: 10ms }
`;

describe('parseDuration', () => {
  it('accepts ms, s and m', () => {
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('2s')).toBe(2000);
    expect(parseDuration('1m')).toBe(60_000);
    expect(parseDuration(42)).toBe(42);
  });
  it('rejects nonsense', () => {
    expect(parseDuration('soon')).toBeNull();
    expect(parseDuration('5 hours')).toBeNull();
  });
});

describe('parseTopology', () => {
  it('applies defaults', () => {
    const t = parseTopology(minimal);
    expect(t.services.a!.queue).toBe(40);
    expect(t.services.a!.variability).toBe(0.3);
    expect(t.client.call.retries).toBe(0);
    expect(t.simulation.duration).toBe(60_000);
    expect(t.policy.failOn).toBe('error');
  });

  it('round-trips through serializeTopology', () => {
    const original = parseTopology(readFileSync('examples/checkout.yaml', 'utf8'));
    const again = parseTopology(serializeTopology(original));
    expect(again).toEqual(original);
  });

  it('reports every problem at once', () => {
    const bad = `
client: { rps: -1, call: { to: missing, timeout: 5s } }
services:
  a: { concurrency: 0, latency: 10ms, calls: [{ to: b, timeout: 1s }] }
  b: { concurrency: 2, latency: 5ms, calls: [{ to: a, timeout: 1s }] }
`;
    try {
      parseTopology(bad);
      expect.unreachable('should have thrown');
    } catch (e) {
      const issues = (e as ConfigError).issues.join('\n');
      expect(issues).toContain('client.rps');
      expect(issues).toContain('unknown service "missing"');
      expect(issues).toContain('concurrency');
      expect(issues).toContain('call cycle');
    }
  });

  it('rejects unknown fields so typos are not silently ignored', () => {
    expect(() => parseTopology(`${minimal}\n  retrys: 3\n`)).toThrow(ConfigError);
  });

  it('rejects oversized documents', () => {
    expect(() => parseTopology(`# ${'x'.repeat(300_000)}`)).toThrow(/exceeds/);
  });

  it('rejects a fault that outlives the simulation', () => {
    const bad = `${minimal}
simulation:
  duration: 10s
  faults: [{ service: a, start: 8s, duration: 5s, capacity: 0.5 }]
`;
    expect(() => parseTopology(bad)).toThrow(/must end before/);
  });

  it('rejects prototype-polluting service names', () => {
    const bad = `
client: { rps: 1, call: { to: a, timeout: 1s } }
services:
  a: { concurrency: 1, latency: 1ms }
  __proto__: { concurrency: 1 }
`;
    expect(() => parseTopology(bad)).toThrow(ConfigError);
  });
});
