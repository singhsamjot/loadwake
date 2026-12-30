import { CLIENT, edges, topoOrder, type Call, type Severity, type Topology } from './model.js';

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  /** Services or edges the finding refers to. */
  where: string[];
  fix?: string;
}

export interface EdgeStats {
  from: string;
  to: string;
  index: number;
  /** Original (non-retry) requests per second offered to this edge. */
  rps: number;
  /** Sustained worst-case attempts per original request on this edge. */
  maxAttempts: number;
  /** Worst-case time the caller can spend on this edge, including retries and backoff. */
  worstCaseMs: number;
}

export interface ServiceStats {
  name: string;
  /** Original requests per second reaching the service. */
  rps: number;
  /** Mean service time including downstream calls, ms. */
  serviceTimeMs: number;
  /** Offered load in concurrent requests (Little's law). */
  offered: number;
  utilization: number;
  /** Depth from the client (client is 0). */
  depth: number;
}

export interface Analysis {
  findings: Finding[];
  services: ServiceStats[];
  edges: EdgeStats[];
  /** Worst-case sustained attempts relative to nominal traffic at the worst service. */
  amplification: number;
  /** Longest time a client can wait, including every retry, ms. */
  criticalPathMs: number;
}

function backoffTotal(c: Call): number {
  let total = 0;
  let b = c.backoff;
  for (let i = 0; i < c.retries; i++) {
    total += b;
    b *= c.backoffMultiplier;
  }
  return total;
}

/** Sustained attempts per request on one edge. A retry budget caps the average. */
export function edgeAmplification(c: Call): number {
  return 1 + (c.retryBudget === null ? c.retries : Math.min(c.retries, c.retryBudget));
}

/** Worst-case time a caller spends on one edge, including every retry. */
export function edgeWorstCase(c: Call): number {
  return (1 + c.retries) * c.timeout + backoffTotal(c);
}

export function analyze(t: Topology): Analysis {
  const findings: Finding[] = [];
  const order = topoOrder(t);
  const depth = new Map<string, number>([[CLIENT, 0]]);
  const rps = new Map<string, number>();
  const edgeStats: EdgeStats[] = [];

  // Propagate request rates from the client downward.
  const offer = (from: string, c: Call, index: number, incoming: number) => {
    const original = incoming * c.probability * c.fanout;
    edgeStats.push({
      from,
      to: c.to,
      index,
      rps: original,
      maxAttempts: edgeAmplification(c),
      worstCaseMs: edgeWorstCase(c),
    });
    rps.set(c.to, (rps.get(c.to) ?? 0) + original);
    depth.set(c.to, Math.max(depth.get(c.to) ?? 0, (depth.get(from) ?? 0) + 1));
  };
  offer(CLIENT, t.client.call, 0, t.client.rps);
  for (const name of order) {
    const s = t.services[name]!;
    s.calls.forEach((c, i) => offer(name, c, i, rps.get(name) ?? 0));
  }

  // Service time: local work plus downstream calls (callees first).
  const serviceTime = new Map<string, number>();
  for (const name of [...order].reverse()) {
    const s = t.services[name]!;
    let downstream = 0;
    for (const c of s.calls) {
      // Fan-out calls run concurrently, so they cost one round trip.
      const each = (serviceTime.get(c.to) ?? t.services[c.to]!.latency) * c.probability;
      downstream = s.mode === 'parallel' ? Math.max(downstream, each) : downstream + each;
    }
    serviceTime.set(name, s.latency + downstream);
  }

  const serviceStats: ServiceStats[] = order.map((name) => {
    const s = t.services[name]!;
    const st = serviceTime.get(name)!;
    const offered = ((rps.get(name) ?? 0) * st) / 1000;
    return { name, rps: rps.get(name) ?? 0, serviceTimeMs: st, offered, utilization: offered / s.concurrency, depth: depth.get(name) ?? 1 };
  });

  // --- Findings -----------------------------------------------------------
  for (const { from, call, index } of edges(t)) {
    if (from !== CLIENT && !serviceTime.has(from)) continue;
    const label = `${from} -> ${call.to}`;
    const where = [from === CLIENT ? 'client.call' : `${from}.calls[${index}]`];
    const callee = t.services[call.to]!;
    const typical = serviceTime.get(call.to)!;

    // Timeout inversion: the caller gives up before the callee can answer.
    const inner = callee.calls.filter((c) => !c.optional).map((c) => c.timeout);
    const calleeWorst = callee.latency + (callee.mode === 'parallel' ? Math.max(0, ...inner) : inner.reduce((a, b) => a + b, 0));
    if (call.timeout < typical * 1.5) {
      findings.push({
        id: 'timeout-too-tight',
        severity: 'error',
        title: `Timeout on ${label} is too close to normal latency`,
        detail: `${label} times out after ${call.timeout}ms but ${call.to} typically needs ${typical.toFixed(0)}ms before any queueing.`,
        where,
        fix: `Raise the timeout on ${label} to at least ${(typical * 3).toFixed(0)}ms, or reduce ${call.to} latency.`,
      });
    } else if (inner.length && call.timeout < calleeWorst) {
      findings.push({
        id: 'timeout-inversion',
        severity: 'warning',
        title: `Timeout inversion on ${label}`,
        detail: `${from} waits ${call.timeout}ms, but ${call.to} allows ${calleeWorst.toFixed(0)}ms for a single attempt at its own downstream calls. ${from} will time out and retry while ${call.to} is still working, which doubles load on the slow dependency.`,
        where,
        fix: `Make timeouts decrease down the call chain: give ${label} a timeout above ${call.to}'s own timeouts, or shorten ${call.to}'s downstream timeouts.`,
      });
    }

    if (call.retries > 0) {
      if (call.retryBudget === null) {
        findings.push({
          id: 'no-retry-budget',
          severity: 'warning',
          title: `Retries on ${label} have no budget`,
          detail: `${label} retries up to ${call.retries} time(s) with no cap on retry volume. When ${call.to} slows down, every request multiplies into ${1 + call.retries} attempts and the extra load keeps ${call.to} slow.`,
          where,
          fix: `Add retryBudget: 0.1 to ${label} so retries stop once they exceed 10% of original traffic.`,
        });
      }
      if (call.backoff === 0) {
        findings.push({
          id: 'no-backoff',
          severity: 'warning',
          title: `Retries on ${label} fire immediately`,
          detail: `${label} retries with no backoff, so a failure produces an instant burst of ${1 + call.retries}x traffic.`,
          where,
          fix: `Set backoff on ${label}, for example backoff: 50ms with backoffMultiplier: 2.`,
        });
      } else if (call.jitter < 0.5) {
        findings.push({
          id: 'low-jitter',
          severity: 'warning',
          title: `Retries on ${label} have little jitter`,
          detail: `${label} uses jitter ${call.jitter}. Synchronized retries arrive in waves and keep the callee oscillating between overload and idle.`,
          where,
          fix: `Set jitter: 1 on ${label} (full jitter).`,
        });
      }
      if (!call.breaker && call.retryBudget === null) {
        findings.push({
          id: 'no-breaker',
          severity: 'info',
          title: `No circuit breaker on ${label}`,
          detail: `${label} keeps sending traffic to ${call.to} even when nearly every call fails.`,
          where,
          fix: `Add breaker: true to ${label}.`,
        });
      }
    }
  }

  for (const s of serviceStats) {
    const svc = t.services[s.name]!;
    if (s.utilization > t.policy.maxUtilization) {
      findings.push({
        id: 'high-utilization',
        severity: s.utilization >= 1 ? 'error' : 'warning',
        title: `${s.name} runs at ${(s.utilization * 100).toFixed(0)}% utilization`,
        detail: `${s.name} receives ${s.rps.toFixed(1)} req/s at about ${s.serviceTimeMs.toFixed(0)}ms each, which needs ${s.offered.toFixed(1)} concurrent slots against a limit of ${svc.concurrency}. Queueing delay grows sharply above ${(t.policy.maxUtilization * 100).toFixed(0)}%.`,
        where: [s.name],
        fix: `Raise ${s.name} concurrency to at least ${Math.ceil(s.offered / t.policy.maxUtilization)} or reduce its service time.`,
      });
    }
    if (svc.queue > svc.concurrency * 20) {
      findings.push({
        id: 'deep-queue',
        severity: 'warning',
        title: `${s.name} has a very deep queue`,
        detail: `${s.name} queues up to ${svc.queue} requests for ${svc.concurrency} workers. A deep queue hides overload until requests are already past their callers' timeouts.`,
        where: [s.name],
        fix: `Cap ${s.name} queue near ${svc.concurrency * 4} so overload fails fast.`,
      });
    }
    if (!svc.dropExpired) {
      const callers = edges(t).filter((e) => e.call.to === s.name && e.call.retries > 0);
      if (callers.length) {
        findings.push({
          id: 'no-deadline-propagation',
          severity: 'info',
          title: `${s.name} keeps working after callers give up`,
          detail: `Callers retry ${s.name}, but ${s.name} still processes requests whose caller has already timed out. That wasted work is what keeps a retry storm alive after the trigger ends.`,
          where: [s.name],
          fix: `Set dropExpired: true on ${s.name} and propagate deadlines from callers.`,
        });
      }
    }
  }

  // Amplification compounds along each path. Merge paths weighted by traffic.
  const worst = new Map<string, number>([[t.client.call.to, t.client.rps * edgeAmplification(t.client.call)]]);
  for (const name of order) {
    for (const c of t.services[name]!.calls) {
      worst.set(c.to, (worst.get(c.to) ?? 0) + (worst.get(name) ?? 0) * c.probability * c.fanout * edgeAmplification(c));
    }
  }
  let amplification = 1;
  let worstService = t.client.call.to;
  for (const name of order) {
    const base = rps.get(name) ?? 0;
    const f = base ? (worst.get(name) ?? 0) / base : 1;
    if (f > amplification) {
      amplification = f;
      worstService = name;
    }
  }
  if (amplification > t.policy.maxAmplification) {
    findings.push({
      id: 'amplification',
      severity: 'error',
      title: `Retries can amplify load ${amplification.toFixed(1)}x`,
      detail: `Stacked retries along the call chain can push ${worstService} to ${amplification.toFixed(1)}x its normal traffic. The policy limit is ${t.policy.maxAmplification}x.`,
      where: [worstService],
      fix: 'Retry at one layer only, or add retry budgets at every layer that retries.',
    });
  }

  const criticalPathMs = edgeWorstCase(t.client.call);

  const rank: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { findings, services: serviceStats, edges: edgeStats, amplification, criticalPathMs };
}
