import { cloneTopology, edges, type Topology } from './model.js';
import { simulate } from './simulate.js';
import { isFailure, verdict, type VerdictKind } from './verdict.js';

export interface Candidate {
  id: string;
  title: string;
  /** Human-readable description of the change. */
  change: string;
  apply: (t: Topology) => void;
}

export interface RemediationResult {
  id: string;
  title: string;
  change: string;
  verdict: VerdictKind;
  recoverySuccess: number;
  success: number;
  p99: number;
  amplification: number;
  /** True when this change alone restores recovery. */
  fixes: boolean;
}

export interface RemediationReport {
  baseline: { verdict: VerdictKind; recoverySuccess: number; success: number };
  results: RemediationResult[];
  /** The least invasive change that restores recovery, if the baseline fails. */
  best: RemediationResult | null;
}

/** Candidate fixes, ordered from least to most invasive. */
export function candidates(t: Topology): Candidate[] {
  const list: Candidate[] = [];
  const retrying = edges(t).filter((e) => e.call.retries > 0);

  if (retrying.some((e) => e.call.retryBudget === null)) {
    list.push({
      id: 'retry-budget',
      title: 'Add retry budgets',
      change: 'Set retryBudget: 0.1 on every edge that retries without one.',
      apply: (x) => {
        for (const e of edges(x)) if (e.call.retries > 0 && e.call.retryBudget === null) e.call.retryBudget = 0.1;
      },
    });
  }
  if (retrying.some((e) => e.from !== 'client') && t.client.call.retries > 0) {
    list.push({
      id: 'edge-only-retries',
      title: 'Retry only at the edge',
      change: 'Keep retries on the client call and remove them from every inner call.',
      apply: (x) => {
        for (const s of Object.values(x.services)) for (const c of s.calls) c.retries = 0;
      },
    });
  }
  if (retrying.some((e) => e.call.jitter < 1 && e.call.backoff > 0)) {
    list.push({
      id: 'full-jitter',
      title: 'Use full jitter',
      change: 'Set jitter: 1 on every retrying edge so retries spread out.',
      apply: (x) => {
        for (const e of edges(x)) if (e.call.retries > 0) e.call.jitter = 1;
      },
    });
  }
  if (retrying.some((e) => !e.call.breaker)) {
    list.push({
      id: 'circuit-breaker',
      title: 'Add circuit breakers',
      change: 'Add a circuit breaker to every retrying edge.',
      apply: (x) => {
        for (const e of edges(x)) {
          if (e.call.retries > 0 && !e.call.breaker) e.call.breaker = { threshold: 0.5, minRequests: 20, window: 5000, cooldown: 5000 };
        }
      },
    });
  }
  if (retrying.some((e) => e.call.retries > 1)) {
    list.push({
      id: 'fewer-retries',
      title: 'Retry at most once',
      change: 'Cap retries at 1 on every edge.',
      apply: (x) => {
        for (const e of edges(x)) e.call.retries = Math.min(e.call.retries, 1);
      },
    });
  }
  if (Object.values(t.services).some((s) => !s.dropExpired)) {
    list.push({
      id: 'drop-expired',
      title: 'Drop expired work',
      change: 'Set dropExpired: true on every service so abandoned requests stop consuming capacity.',
      apply: (x) => {
        for (const s of Object.values(x.services)) s.dropExpired = true;
      },
    });
  }
  if (Object.values(t.services).some((s) => s.queue > s.concurrency * 4)) list.push({
    id: 'shallower-queues',
    title: 'Shorten queues',
    change: 'Cap every queue at four times the service concurrency so overload fails fast.',
    apply: (x) => {
      for (const s of Object.values(x.services)) s.queue = Math.min(s.queue, s.concurrency * 4);
    },
  });
  list.push({
    id: 'more-capacity',
    title: 'Add 50% capacity',
    change: 'Raise concurrency by 50% on every service.',
    apply: (x) => {
      for (const s of Object.values(x.services)) s.concurrency = Math.ceil(s.concurrency * 1.5);
    },
  });
  return list;
}

/** Return a copy of the topology with one candidate fix applied. */
export function applyFix(t: Topology, id: string): Topology {
  const out = cloneTopology(t);
  candidates(t).find((c) => c.id === id)?.apply(out);
  return out;
}

/** Simulate each candidate fix and rank the ones that restore recovery. */
export function remediate(t: Topology, seed?: number): RemediationReport {
  const run = (x: Topology) => {
    const r = simulate(x, seed !== undefined ? { seed } : {});
    return { result: r, verdict: verdict(x, r) };
  };
  const base = run(t);
  const results: RemediationResult[] = candidates(t).map((c) => {
    const variant = cloneTopology(t);
    c.apply(variant);
    const { result, verdict: v } = run(variant);
    return {
      id: c.id,
      title: c.title,
      change: c.change,
      verdict: v.kind,
      recoverySuccess: v.recoverySuccess,
      success: result.client.success,
      p99: result.client.p99,
      amplification: result.amplification,
      fixes: !isFailure(v.kind),
    };
  });

  // Array.prototype.sort is stable, so ties keep the least invasive fix first.
  const best = isFailure(base.verdict.kind) ? (results.find((r) => r.fixes) ?? null) : null;
  results.sort((a, b) => Number(b.fixes) - Number(a.fixes) || (a.fixes ? 0 : b.recoverySuccess - a.recoverySuccess));
  return {
    baseline: { verdict: base.verdict.kind, recoverySuccess: base.verdict.recoverySuccess, success: base.result.client.success },
    results,
    best,
  };
}
