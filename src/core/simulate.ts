import { EventHeap } from './heap.js';
import { CLIENT, topoOrder, type Call, type Fault, type Service, type Topology } from './model.js';
import { Rng } from './rng.js';

export type Outcome = 'ok' | 'error' | 'timeout' | 'rejected' | 'shed';

export interface Bucket {
  /** Bucket start time, ms. */
  t: number;
  /** Client requests that started in this bucket. */
  completed: number;
  succeeded: number;
  /** Success ratio of client requests started in this bucket. */
  success: number;
  /** Attempts caused by client requests started in this bucket. */
  attempts: Record<string, number>;
  originals: Record<string, number>;
  /** Highest per-service ratio of attempts to nominal (retry-free) traffic. */
  amplification: number;
  utilization: Record<string, number>;
  p99: number;
}

export interface ServiceSummary {
  name: string;
  attempts: number;
  /** First attempts, including those caused by an upstream retry. */
  originals: number;
  retries: number;
  /** Attempts refused by a full queue or an open breaker. */
  rejected: number;
  /** Work dropped because the caller had already given up. */
  shed: number;
  timedOut: number;
  errors: number;
  peakQueue: number;
  /** Attempts relative to the traffic expected with no retries anywhere. */
  amplification: number;
}

export interface SimResult {
  seed: number;
  duration: number;
  bucketMs: number;
  client: {
    requests: number;
    succeeded: number;
    success: number;
    p50: number;
    p99: number;
    outcomes: Record<Outcome, number>;
  };
  services: ServiceSummary[];
  timeline: Bucket[];
  /** Highest per-service amplification over the whole run. */
  amplification: number;
  truncated: boolean;
}

export interface SimOptions {
  bucketMs?: number;
  seed?: number;
  maxRequests?: number;
}

interface BreakerState {
  openUntil: number;
  open: boolean;
  probing: boolean;
  outcomes: { t: number; ok: boolean }[];
  head: number;
  failures: number;
}

/** Per-edge state shared by every call on that edge. */
interface EdgeState {
  call: Call;
  target: ServiceState;
  tokens: number;
  tokenCap: number;
  breaker: BreakerState;
}

/** One logical call from a caller to a callee, across all of its retries. */
interface CallState {
  edge: EdgeState;
  parent: Work | null;
  attemptNo: number;
  settled: boolean;
  startedAt: number;
  /** Timeline bucket of the client request that caused this call. */
  cohort: number;
  /** Background traffic generated after the measured window. */
  shadow: boolean;
  lastFailure: Outcome;
  current: Work | null;
}

/** One attempt executing inside a service. */
interface Work {
  call: CallState;
  state: ServiceState;
  abandoned: boolean;
  pending: number;
  failed: boolean;
  next: number;
}

interface ServiceState {
  svc: Service;
  edges: EdgeState[];
  busy: number;
  queue: Work[];
  head: number;
  capMul: number;
  latMul: number;
  errRate: number;
  /** Expected attempts per client request with no retries. */
  nominal: number;
  stats: ServiceSummary;
}

interface Ev {
  time: number;
  seq: number;
  run: () => void;
}

const MAX_EVENTS = 6_000_000;

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = Float64Array.from(values).sort();
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i]!;
}

/** Expected attempts at each service per client request, assuming no retries. */
export function nominalLoad(t: Topology): Map<string, number> {
  const load = new Map<string, number>([[t.client.call.to, 1]]);
  for (const name of topoOrder(t)) {
    const here = load.get(name) ?? 0;
    for (const c of t.services[name]!.calls) load.set(c.to, (load.get(c.to) ?? 0) + here * c.fanout * c.probability);
  }
  return load;
}

export function simulate(t: Topology, opts: SimOptions = {}): SimResult {
  const seed = opts.seed ?? t.simulation.seed;
  // Separate streams keep arrivals identical when only retry policy changes.
  const arrivals = new Rng(seed);
  const rng = new Rng((seed ^ 0x9e3779b9) >>> 0);
  const duration = t.simulation.duration;
  const bucketMs = opts.bucketMs ?? Math.max(250, Math.ceil(duration / 120));
  const maxRequests = opts.maxRequests ?? 200_000;

  const heap = new EventHeap<Ev>();
  let seq = 0;
  let now = 0;
  let truncated = false;
  const at = (time: number, run: () => void) => heap.push({ time, seq: seq++, run });

  const order = topoOrder(t);
  const nominal = nominalLoad(t);
  const states = new Map<string, ServiceState>();
  for (const name of order) {
    const svc = t.services[name]!;
    states.set(name, {
      svc,
      edges: [],
      busy: 0,
      queue: [],
      head: 0,
      capMul: 1,
      latMul: 1,
      errRate: svc.errorRate,
      nominal: nominal.get(name) ?? 0,
      stats: { name, attempts: 0, originals: 0, retries: 0, rejected: 0, shed: 0, timedOut: 0, errors: 0, peakQueue: 0, amplification: 1 },
    });
  }
  const makeEdge = (call: Call): EdgeState => {
    // The bucket holds up to ten seconds of retry credit at the nominal rate.
    const rate = (t.client.rps * (nominal.get(call.to) ?? 1)) / Math.max(1, call.fanout);
    const tokenCap = call.retryBudget ? Math.max(3, call.retryBudget * rate * 10) : 0;
    return {
      call,
      target: states.get(call.to)!,
      tokens: tokenCap,
      tokenCap,
      breaker: { openUntil: 0, open: false, probing: false, outcomes: [], head: 0, failures: 0 },
    };
  };
  for (const s of states.values()) s.edges = s.svc.calls.map(makeEdge);
  const root = makeEdge(t.client.call);
  const stateList = [...states.values()];

  // --- metrics -------------------------------------------------------------
  const bucketCount = Math.ceil(duration / bucketMs);
  const zeros = () => Object.fromEntries(order.map((n) => [n, 0])) as Record<string, number>;
  const buckets: Bucket[] = Array.from({ length: bucketCount }, (_, i) => ({
    t: i * bucketMs,
    completed: 0,
    succeeded: 0,
    success: 1,
    attempts: zeros(),
    originals: zeros(),
    amplification: 1,
    utilization: zeros(),
    p99: 0,
  }));
  const latencies: number[][] = buckets.map(() => []);
  const busyArea = buckets.map(zeros);
  const allLatencies: number[] = [];
  const bucketIndex = (time: number) => Math.min(bucketCount - 1, Math.floor(time / bucketMs));

  let lastTick = 0;
  const advance = () => {
    const end = Math.min(now, duration);
    while (lastTick < end) {
      const i = bucketIndex(lastTick);
      const edge = Math.min(end, (i + 1) * bucketMs);
      const area = busyArea[i]!;
      for (const s of stateList) if (s.busy) area[s.svc.name]! += s.busy * (edge - lastTick);
      lastTick = edge;
    }
  };

  const outcomes: Record<Outcome, number> = { ok: 0, error: 0, timeout: 0, rejected: 0, shed: 0 };
  const scratch = { attempts: 0, originals: 0, retries: 0, rejected: 0, timedOut: 0, peakQueue: 0 };
  let clientRequests = 0;
  let clientSucceeded = 0;

  // --- circuit breakers and retry budgets ----------------------------------
  const breakerAllows = (e: EdgeState): boolean => {
    if (!e.call.breaker) return true;
    const b = e.breaker;
    if (!b.open) return true;
    if (now < b.openUntil || b.probing) return false;
    b.probing = true; // half-open: let a single probe through
    return true;
  };

  const breakerRecord = (e: EdgeState, ok: boolean) => {
    const cfg = e.call.breaker;
    if (!cfg) return;
    const b = e.breaker;
    if (b.open) {
      if (!b.probing) return;
      b.probing = false;
      if (ok) {
        b.open = false;
        b.outcomes = [];
        b.head = 0;
        b.failures = 0;
      } else {
        b.openUntil = now + cfg.cooldown;
      }
      return;
    }
    b.outcomes.push({ t: now, ok });
    if (!ok) b.failures++;
    while (now - b.outcomes[b.head]!.t > cfg.window) {
      if (!b.outcomes[b.head]!.ok) b.failures--;
      b.head++;
    }
    if (b.head > 1024) {
      b.outcomes = b.outcomes.slice(b.head);
      b.head = 0;
    }
    const n = b.outcomes.length - b.head;
    if (n >= cfg.minRequests && b.failures / n >= cfg.threshold) {
      b.open = true;
      b.openUntil = now + cfg.cooldown;
    }
  };

  const budgetAllows = (e: EdgeState) => e.call.retryBudget === null || e.tokens >= 1;

  /** True when nobody upstream is waiting for this work any more. */
  const expired = (w: Work): boolean => {
    for (let cur: Work | null = w; cur; cur = cur.call.parent) if (cur.abandoned) return true;
    return false;
  };
  const shouldDrop = (w: Work) => w.state.svc.dropExpired && expired(w);

  // --- call lifecycle ------------------------------------------------------
  const newCall = (edge: EdgeState, parent: Work | null): CallState => ({
    edge,
    parent,
    attemptNo: 0,
    settled: false,
    startedAt: now,
    cohort: parent ? parent.call.cohort : bucketIndex(now),
    shadow: parent ? parent.call.shadow : now >= duration,
    lastFailure: 'error',
    current: null,
  });

  const settle = (c: CallState, outcome: Outcome) => {
    if (c.settled) return;
    c.settled = true;
    const parent = c.parent;
    if (!parent) {
      if (c.shadow) return;
      outcomes[outcome]++;
      const i = bucketIndex(c.startedAt);
      const b = buckets[i]!;
      b.completed++;
      if (outcome === 'ok') {
        b.succeeded++;
        clientSucceeded++;
      }
      const latency = now - c.startedAt;
      latencies[i]!.push(latency);
      allLatencies.push(latency);
      return;
    }
    if (outcome !== 'ok' && !c.edge.call.optional) parent.failed = true;
    parent.pending--;
    if (parent.pending > 0) return;
    if (parent.state.svc.mode === 'sequential' && !parent.failed) {
      parent.next++;
      issueNext(parent);
    } else {
      release(parent);
    }
  };

  const failAttempt = (c: CallState, outcome: Outcome) => {
    const e = c.edge;
    const call = e.call;
    c.lastFailure = outcome;
    c.current = null;
    const cancelled = c.parent !== null && shouldDrop(c.parent);
    if (c.attemptNo < call.retries && !cancelled && !e.breaker.open && budgetAllows(e)) {
      const base = call.backoff * Math.pow(call.backoffMultiplier, c.attemptNo);
      const delay = base * (1 - call.jitter * rng.next());
      at(now + delay, () => {
        if ((c.parent && shouldDrop(c.parent)) || !budgetAllows(e)) return settle(c, c.lastFailure);
        if (call.retryBudget !== null) e.tokens -= 1;
        c.attemptNo++;
        startAttempt(c);
      });
      return;
    }
    settle(c, outcome);
  };

  const capacityOf = (s: ServiceState) => (s.capMul <= 0 ? 0 : Math.max(1, Math.round(s.svc.concurrency * s.capMul)));
  const queued = (s: ServiceState) => s.queue.length - s.head;

  const startAttempt = (c: CallState) => {
    const e = c.edge;
    const s = e.target;
    const st = c.shadow ? scratch : s.stats;
    if (!breakerAllows(e)) {
      st.rejected++;
      return settle(c, 'rejected');
    }
    st.attempts++;
    if (c.attemptNo > 0) st.retries++;
    else {
      st.originals++;
      if (e.call.retryBudget !== null) e.tokens = Math.min(e.tokenCap, e.tokens + e.call.retryBudget);
    }
    // Attribute attempts to the originating request so that a draining queue
    // is not mistaken for retry amplification.
    if (!c.shadow) {
      const b = buckets[c.cohort]!;
      b.attempts[s.svc.name]!++;
      if (c.attemptNo === 0) b.originals[s.svc.name]!++;
    }

    const free = s.busy < capacityOf(s);
    if (!free && queued(s) >= s.svc.queue) {
      st.rejected++;
      breakerRecord(e, false);
      return failAttempt(c, 'rejected');
    }
    const w: Work = { call: c, state: s, abandoned: false, pending: 0, failed: false, next: 0 };
    c.current = w;
    at(now + e.call.timeout, () => {
      if (c.settled || c.current !== w) return;
      st.timedOut++;
      // The caller stops waiting. Unless the callee drops expired work, the
      // attempt keeps consuming capacity, which is what sustains a storm.
      w.abandoned = true;
      breakerRecord(e, false);
      failAttempt(c, 'timeout');
    });
    if (free) beginWork(w);
    else {
      s.queue.push(w);
      st.peakQueue = Math.max(st.peakQueue, queued(s));
    }
  };

  const beginWork = (w: Work) => {
    const s = w.state;
    advance();
    s.busy++;
    const latency = rng.lognormal(s.svc.latency, s.svc.variability) * s.latMul;
    at(now + latency, () => {
      if (s.errRate > 0 && rng.next() < s.errRate) {
        if (!w.call.shadow) s.stats.errors++;
        w.failed = true;
        return release(w);
      }
      issueNext(w);
    });
  };

  const issue = (w: Work, e: EdgeState): boolean => {
    if (e.call.probability < 1 && rng.next() >= e.call.probability) return false;
    // Fan-out calls run concurrently. Reserve all slots before any can settle.
    w.pending += e.call.fanout;
    return true;
  };

  const issueNext = (w: Work) => {
    const s = w.state;
    if (s.edges.length && shouldDrop(w)) {
      if (!w.call.shadow) s.stats.shed++;
      w.failed = true;
      return release(w);
    }
    if (s.svc.mode === 'parallel') {
      const chosen = s.edges.filter((e) => issue(w, e));
      if (!chosen.length) return release(w);
      for (const e of chosen) for (let f = 0; f < e.call.fanout; f++) startAttempt(newCall(e, w));
      return;
    }
    while (w.next < s.edges.length) {
      const e = s.edges[w.next]!;
      if (issue(w, e)) {
        for (let f = 0; f < e.call.fanout; f++) startAttempt(newCall(e, w));
        return;
      }
      w.next++;
    }
    release(w);
  };

  const release = (w: Work) => {
    const s = w.state;
    advance();
    s.busy--;
    if (!w.abandoned) {
      w.call.current = null;
      breakerRecord(w.call.edge, !w.failed);
      if (w.failed) failAttempt(w.call, 'error');
      else settle(w.call, 'ok');
    }
    drain(s);
  };

  const drain = (s: ServiceState) => {
    while (queued(s) > 0 && s.busy < capacityOf(s)) {
      const w = s.queue[s.head++]!;
      if (shouldDrop(w)) {
        if (!w.call.shadow) s.stats.shed++;
        if (!w.abandoned) {
          w.call.current = null;
          breakerRecord(w.call.edge, false);
          settle(w.call, 'shed');
        }
        continue;
      }
      beginWork(w);
    }
    if (queued(s) === 0) {
      s.queue = [];
      s.head = 0;
    }
  };

  // --- faults and arrivals -------------------------------------------------
  const active = new Set<Fault>();
  let loadMul = 1;
  const applyFaults = () => {
    loadMul = 1;
    for (const s of stateList) {
      s.capMul = 1;
      s.latMul = 1;
      s.errRate = s.svc.errorRate;
    }
    for (const f of active) {
      loadMul *= f.load;
      const s = f.service ? states.get(f.service) : undefined;
      if (!s) continue;
      s.capMul *= f.capacity;
      s.latMul *= f.latency;
      if (f.errorRate !== null) s.errRate = Math.max(s.errRate, f.errorRate);
    }
    for (const s of stateList) drain(s);
  };
  for (const f of t.simulation.faults) {
    at(f.start, () => {
      active.add(f);
      applyFaults();
    });
    at(f.start + f.duration, () => {
      active.delete(f);
      applyFaults();
    });
  }

  const scheduleClient = () => {
    const next = now + arrivals.exponential((t.client.rps * loadMul) / 1000);
    at(next, () => {
      // Keep traffic flowing after the window so the last measured requests
      // compete for capacity like any others.
      if (now < duration) {
        if (clientRequests >= maxRequests) {
          truncated = true;
          return;
        }
        clientRequests++;
      }
      scheduleClient();
      startAttempt(newCall(root, null));
    });
  };
  scheduleClient();

  // Keep running past the end so every request that started gets an outcome.
  let settledClients = 0;
  while (heap.size) {
    if (seq > MAX_EVENTS) throw new Error('simulation exceeded the event budget; shorten the run, lower rps, or add retry budgets');
    const e = heap.pop()!;
    if (e.time >= duration) {
      settledClients = outcomes.ok + outcomes.error + outcomes.timeout + outcomes.rejected + outcomes.shed;
      if (settledClients >= clientRequests) break;
    }
    now = e.time;
    e.run();
  }
  now = Math.max(now, duration);
  advance();

  // --- aggregation ---------------------------------------------------------
  // Amplification is noisy in short buckets, so smooth it over ~2 seconds.
  const span = Math.max(1, Math.round(2000 / bucketMs));
  let previous = 1;
  buckets.forEach((b, i) => {
    b.success = b.completed ? b.succeeded / b.completed : previous;
    previous = b.success;
    b.p99 = percentile(latencies[i]!, 0.99);
    const win = buckets.slice(Math.max(0, i - span + 1), i + 1);
    const started = win.reduce((n, x) => n + x.completed, 0);
    let amp = 1;
    const width = Math.min(bucketMs, duration - b.t);
    for (const s of stateList) {
      const n = s.svc.name;
      b.utilization[n] = Math.min(1, busyArea[i]![n]! / width / s.svc.concurrency);
      const expected = started * s.nominal;
      if (expected >= 5) amp = Math.max(amp, win.reduce((sum, x) => sum + x.attempts[n]!, 0) / expected);
    }
    b.amplification = amp;
  });

  const services = stateList.map((s) => {
    const expected = clientRequests * s.nominal;
    return { ...s.stats, amplification: expected ? s.stats.attempts / expected : 1 };
  });

  return {
    seed,
    duration,
    bucketMs,
    client: {
      requests: clientRequests,
      succeeded: clientSucceeded,
      success: clientRequests ? clientSucceeded / clientRequests : 1,
      p50: percentile(allLatencies, 0.5),
      p99: percentile(allLatencies, 0.99),
      outcomes,
    },
    services,
    timeline: buckets,
    amplification: Math.max(1, ...services.map((s) => s.amplification)),
    truncated,
  };
}
