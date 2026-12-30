import { cloneTopology, type Topology } from './model.js';
import { simulate } from './simulate.js';
import { verdict, type VerdictKind } from './verdict.js';

export interface SweepPoint {
  rps: number;
  success: number;
  recoverySuccess: number;
  p99: number;
  amplification: number;
  verdict: VerdictKind;
}

export interface SweepResult {
  points: SweepPoint[];
  /** Highest swept load that still recovers, or null when even the lowest fails. */
  safeRps: number | null;
  /** Lowest swept load that ends in a metastable or collapsed state. */
  tippingRps: number | null;
}

export interface SweepOptions {
  from?: number;
  to?: number;
  steps?: number;
  seed?: number;
}

/** Run the topology across a range of client loads to find where it tips over. */
export function sweep(t: Topology, opts: SweepOptions = {}): SweepResult {
  const base = t.client.rps;
  const from = opts.from ?? base * 0.25;
  const to = opts.to ?? base * 2;
  const steps = Math.max(2, Math.min(40, opts.steps ?? 8));
  const points: SweepPoint[] = [];

  for (let i = 0; i < steps; i++) {
    const rps = from + ((to - from) * i) / (steps - 1);
    const variant = cloneTopology(t);
    variant.client.rps = rps;
    // Keep each run affordable: the request cap in the parser already bounds this.
    const result = simulate(variant, opts.seed !== undefined ? { seed: opts.seed } : {});
    const v = verdict(variant, result);
    points.push({
      rps: +rps.toFixed(2),
      success: result.client.success,
      recoverySuccess: v.recoverySuccess,
      p99: result.client.p99,
      amplification: result.amplification,
      verdict: v.kind,
    });
  }

  const bad = (p: SweepPoint) => p.verdict === 'metastable' || p.verdict === 'collapsed';
  const firstBad = points.findIndex(bad);
  const safe = firstBad === -1 ? points[points.length - 1]! : firstBad === 0 ? null : points[firstBad - 1]!;
  return {
    points,
    safeRps: safe ? safe.rps : null,
    tippingRps: firstBad === -1 ? null : points[firstBad]!.rps,
  };
}
