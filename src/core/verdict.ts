import type { Topology } from './model.js';
import type { Bucket, SimResult } from './simulate.js';

export type VerdictKind = 'healthy' | 'degraded' | 'metastable' | 'collapsed';

export interface Verdict {
  kind: VerdictKind;
  /** One-sentence explanation suitable for a report headline. */
  summary: string;
  baselineSuccess: number;
  faultSuccess: number;
  recoverySuccess: number;
  /** Peak ratio of attempts to nominal traffic at any one service. */
  peakAmplification: number;
  /** Milliseconds from the end of the last fault until success stayed recovered, or null. */
  recoveryMs: number | null;
  /** Services whose traffic stayed amplified after the fault ended. */
  sustaining: string[];
}

export const isFailure = (k: VerdictKind) => k === 'metastable' || k === 'collapsed';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** Request-weighted success ratio over [from, to). */
function ratio(xs: Bucket[], from: number, to: number): number | null {
  let n = 0;
  let ok = 0;
  for (const b of xs) {
    if (b.t >= from && b.t < to) {
      n += b.completed;
      ok += b.succeeded;
    }
  }
  return n ? ok / n : null;
}

/**
 * Classify a run. A metastable failure is one where a system that was healthy
 * before the fault does not return to health after the trigger is removed.
 */
export function verdict(t: Topology, result: SimResult): Verdict {
  const faults = t.simulation.faults;
  const min = t.policy.minRecovery;
  const xs = result.timeline;
  const end = result.duration;
  const peakAmplification = xs.reduce((m, b) => Math.max(m, b.amplification), 1);

  if (!faults.length) {
    const s = result.client.success;
    const kind: VerdictKind = s >= min ? 'healthy' : 'collapsed';
    return {
      kind,
      summary: kind === 'healthy' ? `No fault configured. Success is ${pct(s)} at steady load.` : `The system cannot carry its steady load: success is ${pct(s)} with no fault injected.`,
      baselineSuccess: s,
      faultSuccess: s,
      recoverySuccess: s,
      peakAmplification,
      recoveryMs: kind === 'healthy' ? 0 : null,
      sustaining: [],
    };
  }

  const faultStart = Math.min(...faults.map((f) => f.start));
  const faultEnd = Math.max(...faults.map((f) => f.start + f.duration));
  const tailLen = Math.min(end - faultEnd, Math.max(result.bucketMs * 4, end * 0.15));
  const tailStart = end - tailLen;

  const baseline = ratio(xs, 0, faultStart);
  const baselineSuccess = baseline ?? 1;
  const faultSuccess = ratio(xs, faultStart, faultEnd) ?? 1;
  const recoverySuccess = ratio(xs, tailStart, end) ?? 0;

  // Recovery is the point after which every later window stays healthy.
  const win = Math.max(result.bucketMs, Math.min(3000, (end - faultStart) / 6));
  let recoveryMs: number | null = null;
  if (recoverySuccess >= min) {
    recoveryMs = 0;
    for (let from = end - win; from >= faultEnd; from -= result.bucketMs) {
      const r = ratio(xs, from, from + win);
      if (r !== null && r < min) {
        recoveryMs = from + win - faultEnd;
        break;
      }
    }
  }

  // Lowest success in any window from the start of the fault onward.
  let trough = faultSuccess;
  for (let from = faultStart; from + win <= end; from += win) {
    const r = ratio(xs, from, from + win);
    if (r !== null) trough = Math.min(trough, r);
  }

  const tail = xs.filter((b) => b.t >= tailStart);
  const before = xs.filter((b) => b.t < faultStart);
  const perRequest = (bs: Bucket[], n: string) => {
    const c = bs.reduce((a, b) => a + b.completed, 0);
    return c ? bs.reduce((a, b) => a + b.attempts[n]!, 0) / c : 0;
  };
  const sustaining =
    recoverySuccess < min
      ? result.services.map((s) => s.name).filter((n) => before.length && perRequest(tail, n) > perRequest(before, n) * 1.2)
      : [];

  let kind: VerdictKind;
  let summary: string;
  if (baselineSuccess < min) {
    kind = 'collapsed';
    summary = `The system is unhealthy before any fault: baseline success is ${pct(baselineSuccess)}.`;
  } else if (recoverySuccess >= min) {
    if (trough >= min) {
      kind = 'healthy';
      summary = `The fault is absorbed: success never drops below ${pct(trough)}.`;
    } else {
      kind = 'degraded';
      summary = `The fault drops success to ${pct(faultSuccess)} on average, and the system recovers to ${pct(recoverySuccess)} within ${((recoveryMs ?? 0) / 1000).toFixed(1)}s.`;
    }
  } else {
    kind = 'metastable';
    const after = ((end - faultEnd) / 1000).toFixed(0);
    summary = `Metastable failure: success is still ${pct(recoverySuccess)} at the end of the run, ${after}s after the trigger was removed.`;
    if (sustaining.length) summary += ` Retries keep traffic elevated at ${sustaining.join(', ')}.`;
  }

  return { kind, summary, baselineSuccess, faultSuccess, recoverySuccess, peakAmplification, recoveryMs, sustaining };
}
