import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { ensemble, parseTopology, wilson } from '../src/index.js';

const load = (f: string) => parseTopology(readFileSync(`examples/${f}.yaml`, 'utf8'));

describe('ensemble', () => {
  it('computes Wilson intervals', () => {
    const [lo, hi] = wilson(5, 10);
    expect(lo).toBeCloseTo(0.2366, 3);
    expect(hi).toBeCloseTo(0.7634, 3);
    expect(wilson(0, 10)[0]).toBeCloseTo(0, 10);
  });

  it('aggregates consecutive seeds', () => {
    const e = ensemble(load('checkout'), 4);
    expect(e.runs.map((r) => r.seed)).toEqual([7, 8, 9, 10]);
    expect(e.majority).toBe('metastable');
    expect(e.failureRate).toBe(1);
  });

  it('rejects invalid run counts', () => {
    expect(() => ensemble(load('checkout'), 0)).toThrow(RangeError);
  });
});

describe('cli --runs', () => {
  beforeAll(() => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterAll(() => vi.restoreAllMocks());

  it('gates on the failure rate', () => {
    expect(main(['simulate', 'examples/checkout.yaml', '--runs', '3'])).toBe(1);
    expect(main(['simulate', 'examples/checkout.yaml', '--runs', '3', '--max-failure', '1', '--json'])).toBe(0);
    expect(main(['simulate', 'examples/read-fanout.yaml', '--runs', '3'])).toBe(0);
  });

  it('rejects misuse', () => {
    expect(main(['check', 'examples/checkout.yaml', '--runs', '3'])).toBe(2);
    expect(main(['simulate', 'examples/checkout.yaml', '--max-failure', '0.5'])).toBe(2);
  });
});
