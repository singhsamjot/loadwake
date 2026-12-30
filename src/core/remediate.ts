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
  /** A combination of changes found when no single change works. */
  combined: RemediationResult | null;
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

/** Return a copy of the topology with one fix, or several joined by "+", applied. */
export function applyFix(t: Topology, id: string): Topology {
  const out = cloneTopology(t);
  const all = candidates(t);
  for (const part of id.split('+')) all.find((c) => c.id === part)?.apply(out);
  return out;
}

function evaluate(t: Topology, c: Pick<Candidate, 'id' | 'title' | 'change'>, seed?: number): RemediationResult {
  const result = simulate(t, seed !== undefined ? { seed } : {});
  const v = verdict(t, result);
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
}

const score = (r: { recoverySuccess: number; success: number }) => r.recoverySuccess * 2 + r.success;

/**
 * Greedy forward selection over at most `depth` changes, followed by a
 * pruning pass that drops any change the combination does not need.
 */
function combine(t: Topology, pool: Candidate[], singles: RemediationResult[], seed?: number, depth = 3): RemediationResult | null {
  const run = (set: Candidate[]) => {
    const x = cloneTopology(t);
    for (const c of set) c.apply(x);
    return evaluate(x, { id: set.map((c) => c.id).join('+'), title: set.map((c) => c.title).join(' + '), change: set.map((c) => c.change).join(' ') }, seed);
  };
  const first = [...singles].sort((a, b) => score(b) - score(a))[0];
  if (!first) return null;
  let chosen = [pool.find((c) => c.id === first.id)!];
  while (chosen.length < depth) {
    let pick: { c: Candidate; r: RemediationResult } | null = null;
    for (const c of pool) {
      if (chosen.includes(c)) continue;
      const r = run([...chosen, c]);
      if (r.fixes) {
        pick = { c, r };
        break;
      }
      if (!pick || score(r) > score(pick.r)) pick = { c, r };
    }
    if (!pick) return null;
    chosen = [...chosen, pick.c];
    if (pick.r.fixes) {
      let result = pick.r;
      for (const c of [...chosen]) {
        if (chosen.length === 1) break;
        const rest = chosen.filter((x) => x !== c);
        const r = run(rest);
        if (r.fixes) {
          chosen = rest;
          result = r;
        }
      }
      return result;
    }
  }
  return null;
}

/** Simulate each candidate fix and rank the ones that restore recovery. */
export function remediate(t: Topology, seed?: number): RemediationReport {
  const base = evaluate(t, { id: 'base', title: '', change: '' }, seed);
  const pool = candidates(t);
  const results = pool.map((c) => {
    const variant = cloneTopology(t);
    c.apply(variant);
    return evaluate(variant, c, seed);
  });

  // Array.prototype.sort is stable, so ties keep the least invasive fix first.
  const best = base.fixes ? null : (results.find((r) => r.fixes) ?? null);
  const combined = base.fixes || best ? null : combine(t, pool, results, seed);
  results.sort((a, b) => Number(b.fixes) - Number(a.fixes) || (a.fixes ? 0 : b.recoverySuccess - a.recoverySuccess));
  return {
    baseline: { verdict: base.verdict, recoverySuccess: base.recoverySuccess, success: base.success },
    results,
    best,
    combined,
  };
}
