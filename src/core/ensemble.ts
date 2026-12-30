import type { Topology } from './model.js';
import { simulate } from './simulate.js';
import { isFailure, verdict, type Verdict, type VerdictKind } from './verdict.js';

export interface EnsembleRun {
  seed: number;
  verdict: Verdict;
  success: number;
  p99: number;
}

export interface Ensemble {
  runs: EnsembleRun[];
  counts: Record<VerdictKind, number>;
  /** Share of runs that ended metastable or collapsed. */
  failureRate: number;
  /** 95% Wilson score interval for the failure rate. */
  failureInterval: [number, number];
  /** Most frequent verdict. Ties go to the more severe one. */
  majority: VerdictKind;
  meanSuccess: number;
  meanRecovery: number;
}

const SEVERITY: VerdictKind[] = ['healthy', 'degraded', 'metastable', 'collapsed'];

/** 95% Wilson score interval, which stays sensible for small samples. */
export function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.959964;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/** Simulate the same topology over consecutive seeds starting at the configured one. */
export function ensemble(t: Topology, runs: number): Ensemble {
  if (!Number.isInteger(runs) || runs < 1 || runs > 100) throw new RangeError('runs must be an integer between 1 and 100');
  const counts: Record<VerdictKind, number> = { healthy: 0, degraded: 0, metastable: 0, collapsed: 0 };
  const out: EnsembleRun[] = [];
  for (let i = 0; i < runs; i++) {
    const seed = (t.simulation.seed + i) >>> 0;
    const r = simulate(t, { seed });
    const v = verdict(t, r);
    counts[v.kind]++;
    out.push({ seed, verdict: v, success: r.client.success, p99: r.client.p99 });
  }
  const failures = out.filter((r) => isFailure(r.verdict.kind)).length;
  const mean = (f: (r: EnsembleRun) => number) => out.reduce((a, r) => a + f(r), 0) / runs;
  return {
    runs: out,
    counts,
    failureRate: failures / runs,
    failureInterval: wilson(failures, runs),
    majority: SEVERITY.reduce((best, k) => (counts[k] >= counts[best] ? k : best)),
    meanSuccess: mean((r) => r.success),
    meanRecovery: mean((r) => r.verdict.recoverySuccess),
  };
}
