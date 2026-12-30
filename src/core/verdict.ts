import type { Topology } from './model.js';
import type { SimResult } from './simulate.js';

export type VerdictKind = 'healthy' | 'degraded' | 'metastable' | 'collapsed';

export interface Verdict {
  kind: VerdictKind;
  /** One-sentence explanation suitable for a report headline. */
  summary: string;
  baselineSuccess: number;
  faultSuccess: number;
  recoverySuccess: number;
  /** Peak attempts per original request during and after the fault. */
  peakAmplification: number;
  /** Milliseconds from the end of the last fault until success recovered, or null. */
  recoveryMs: number | null;
  /** Services whose retry amplification stayed elevated after the fault ended. */
  sustaining: string[];
}

function windowMean(result: SimResult, from: number, to: number, pick: (b: SimResult['timeline'][number]) => number): number {
  const xs = result.timeline.filter((b) => b.t >= from && b.t < to);
  if (!xs.length) return 1;
  return xs.reduce((n, b) => n + pick(b), 0) / xs.length;
}

/**
 * Classify a run. A metastable failure is one where the system does not return
 * to its baseline success rate after the trigger is removed, because retries
 * keep the load above capacity.
 */
export function verdict(t: Topology, result: SimResult): Verdict {
  const faults = t.simulation.faults;
  const minRecovery = t.policy.minRecovery;
  const faultStart = faults.length ? Math.min(...faults.map((f) => f.start)) : result.duration * 0.2;
  const faultEnd = faults.length ? Math.max(...faults.map((f) => f.start + f.duration)) : result.duration * 0.3;

  const baselineSuccess = windowMean(result, 0, faultStart, (b) => b.success);
  const faultSuccess = windowMean(result, faultStart, faultEnd, (b) => b.success);
  const tailStart = result.duration - Math.max(result.bucketMs * 4, result.duration * 0.15);
  const recoverySuccess = windowMean(result, Math.max(faultEnd, tailStart), result.duration + 1, (b) => b.success);
  const peakAmplification = result.timeline.reduce((m, b) => Math.max(m, b.amplification), 1);

  // Recovery time: first bucket after the fault where success stays above the bar.
  let recoveryMs: number | null = null;
  const after = result.timeline.filter((b) => b.t >= faultEnd);
  for (let i = 0; i < after.length; i++) {
    const rest = after.slice(i, i + 3);
    if (rest.length && rest.every((b) => b.success >= minRecovery)) {
      recoveryMs = after[i]!.t - faultEnd;
      break;
    }
  }

  const sustaining = result.services.filter((s) => s.amplification > 1.2).map((s) => s.name);

  let kind: VerdictKind;
  let summary: string;
  if (baselineSuccess < minRecovery) {
    kind = 'collapsed';
    summary = `The system never reaches a healthy baseline: success is ${(baselineSuccess * 100).toFixed(1)}% before any fault is injected.`;
  } else if (recoverySuccess >= minRecovery) {
    if (faultSuccess >= minRecovery) {
      kind = 'healthy';
      summary = `The fault is absorbed: success stays at ${(recoverySuccess * 100).toFixed(1)}% and the system never leaves its healthy state.`;
    } else {
      kind = 'degraded';
      summary = `The fault drops success to ${(faultSuccess * 100).toFixed(1)}%, and the system recovers to ${(recoverySuccess * 100).toFixed(1)}%${recoveryMs !== null ? ` within ${(recoveryMs / 1000).toFixed(1)}s` : ''}.`;
    }
  } else if (faultSuccess < minRecovery) {
    kind = 'metastable';
    summary = `Metastable failure: success falls to ${(faultSuccess * 100).toFixed(1)}% during the fault and is still ${(recoverySuccess * 100).toFixed(1)}% at the end of the run, long after the trigger was removed.`;
  } else {
    kind = 'collapsed';
    summary = `The system ends the run at ${(recoverySuccess * 100).toFixed(1)}% success without recovering.`;
  }

  return { kind, summary, baselineSuccess, faultSuccess, recoverySuccess, peakAmplification, recoveryMs, sustaining };
}
