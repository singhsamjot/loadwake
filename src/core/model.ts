/** All durations inside the engine are milliseconds. */

export interface Breaker {
  /** Failure ratio in (0, 1] that opens the breaker. */
  threshold: number;
  /** Minimum outcomes in the window before the breaker may open. */
  minRequests: number;
  window: number;
  cooldown: number;
}

export interface Call {
  to: string;
  /** Per-attempt timeout. */
  timeout: number;
  /** Additional attempts after the first. */
  retries: number;
  backoff: number;
  backoffMultiplier: number;
  /** 0 = fixed delay, 1 = full jitter. */
  jitter: number;
  /** Retries allowed per original request, or null for unlimited. */
  retryBudget: number | null;
  breaker: Breaker | null;
  /** Number of calls issued per parent request. */
  fanout: number;
  /** Probability that a parent request issues this call. */
  probability: number;
  /** Failure of an optional call does not fail the parent. */
  optional: boolean;
}

export interface Service {
  name: string;
  concurrency: number;
  queue: number;
  /** Mean local processing time. */
  latency: number;
  /** Coefficient of variation of local processing time. */
  variability: number;
  errorRate: number;
  /** Drop work whose caller has already given up. */
  dropExpired: boolean;
  mode: 'sequential' | 'parallel';
  calls: Call[];
}

export interface Fault {
  service: string | null;
  start: number;
  duration: number;
  /** Multiplier on concurrency. */
  capacity: number;
  /** Multiplier on latency. */
  latency: number;
  /** Absolute error rate while active, or null to keep the service default. */
  errorRate: number | null;
  /** Multiplier on client load. */
  load: number;
}

export type Severity = 'error' | 'warning' | 'info';

export interface Policy {
  maxAmplification: number;
  maxUtilization: number;
  /** Success ratio required at the end of a run to count as recovered. */
  minRecovery: number;
  failOn: 'error' | 'warning' | 'never';
}

export interface Topology {
  name: string;
  description: string;
  client: { rps: number; call: Call };
  services: Record<string, Service>;
  simulation: { duration: number; seed: number; faults: Fault[] };
  policy: Policy;
}

export const CLIENT = 'client';

export interface Edge {
  from: string;
  call: Call;
  index: number;
}

export function edges(t: Topology): Edge[] {
  const out: Edge[] = [{ from: CLIENT, call: t.client.call, index: 0 }];
  for (const s of Object.values(t.services)) {
    s.calls.forEach((call, index) => out.push({ from: s.name, call, index }));
  }
  return out;
}

/** Services reachable from the client, callers before callees. */
export function topoOrder(t: Topology): string[] {
  const seen = new Set<string>();
  const post: string[] = [];
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const c of t.services[name]!.calls) visit(c.to);
    post.push(name);
  };
  visit(t.client.call.to);
  return post.reverse();
}

export function cloneTopology(t: Topology): Topology {
  return structuredClone(t);
}
