import { EventHeap } from './heap.js';
import { CLIENT, topoOrder, type Call, type Service, type Topology } from './model.js';
import { Rng } from './rng.js';

export type Outcome = 'ok' | 'error' | 'timeout' | 'rejected' | 'shed';

export interface Bucket {
  /** Bucket start time, ms. */
  t: number;
  completed: number;
  succeeded: number;
  /** Client success ratio in this bucket; 1 when nothing completed. */
  success: number;
  attempts: Record<string, number>;
  originals: Record<string, number>;
  /** Attempts divided by original requests across all services. */
  amplification: number;
  utilization: Record<string, number>;
  p99: number;
}

export interface ServiceSummary {
  name: string;
  attempts: number;
  originals: number;
  retries: number;
  rejected: number;
  shed: number;
  timedOut: number;
  errors: number;
  peakQueue: number;
  /** Attempts per original request. */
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
  /** Total service attempts divided by client requests. */
  amplification: number;
  truncated: boolean;
}

export interface SimOptions {
  bucketMs?: number;
  seed?: number;
  maxRequests?: number;
}

/** One outstanding call from a caller to a callee, across all of its retries. */
interface CallState {
  from: string;
  slot: number;
  call: Call;
  parent: Work | null;
  attemptNo: number;
  settled: boolean;
  /** Deadline of the attempt currently in flight. */
  deadline: number;
  /** Identifies the in-flight attempt so stale timeouts are ignored. */
  attemptId: number;
}

interface Work {
  call: CallState;
  /** Attempt this work belongs to; stale attempts finish without reporting. */
  attemptId: number;
  service: Service;
  pending: number;
  failed: boolean;
  next: number;
  queuedAt: number;
}

interface ServiceState {
  svc: Service;
  busy: number;
  queue: Work[];
  stats: ServiceSummary;
}

interface BreakerState {
  open: boolean;
  openedAt: number;
  outcomes: { t: number; ok: boolean }[];
}

type Ev =
  | { time: number; seq: number; kind: 'arrive'; call: CallState; attemptId: number }
  | { time: number; seq: number; kind: 'local'; work: Work }
  | { time: number; seq: number; kind: 'timeout'; call: CallState; attemptId: number }
  | { time: number; seq: number; kind: 'retry'; call: CallState }
  | { time: number; seq: number; kind: 'client' }
  | { time: number; seq: number; kind: 'fault'; index: number; on: boolean };

const MAX_EVENTS = 8_000_000;

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i]!;
}

export function simulate(t: Topology, opts: SimOptions = {}): SimResult {
  const seed = opts.seed ?? t.simulation.seed;
  const rng = new Rng(seed);
  const duration = t.simulation.duration;
  const bucketMs = opts.bucketMs ?? Math.max(250, Math.round(duration / 240));
  const maxRequests = opts.maxRequests ?? 200_000;

  const heap = new EventHeap<Ev>();
  let seq = 0;
  let attemptSeq = 0;
  let truncated = false;
  const schedule = (e: Record<string, unknown> & { time: number; kind: Ev['kind'] }) => {
    if (seq > MAX_EVENTS) throw new Error('simulation exceeded the event budget; shorten the run or lower rps');
    heap.push({ ...(e as unknown as Ev), seq: seq++ });
  };

  const capMul = new Map<string, number>();
  const latMul = new Map<string, number>();
  const errOverride = new Map<string, number | null>();
  let loadMul = 1;

  const states = new Map<string, ServiceState>();
  for (const name of topoOrder(t)) {
    states.set(name, {
      svc: t.services[name]!,
      busy: 0,
      queue: [],
      stats: { name, attempts: 0, originals: 0, retries: 0, rejected: 0, shed: 0, timedOut: 0, errors: 0, peakQueue: 0, amplification: 1 },
    });
  }

  const breakers = new Map<string, BreakerState>();
  const budgets = new Map<string, number>();
  const key = (from: string, slot: number) => `${from}#${slot}`;

  const bucketCount = Math.ceil(duration / bucketMs) + 1;
  const buckets: Bucket[] = [];
  const latencies: number[][] = [];
  const busyArea: Record<string, number>[] = [];
  for (let i = 0; i < bucketCount; i++) {
    const attempts: Record<string, number> = {};
    const originals: Record<string, number> = {};
    const utilization: Record<string, number> = {};
    const area: Record<string, number> = {};
    for (const n of states.keys()) {
      attempts[n] = 0;
      originals[n] = 0;
      utilization[n] = 0;
      area[n] = 0;
    }
    buckets.push({ t: i * bucketMs, completed: 0, succeeded: 0, success: 1, attempts, originals, amplification: 1, utilization, p99: 0 });
    latencies.push([]);
    busyArea.push(area);
  }
  const allLatencies: number[] = [];
  const bucketIndex = (time: number) => Math.min(bucketCount - 1, Math.max(0, Math.floor(time / bucketMs)));

  // Integrate busy time into buckets so utilization is per bucket, not per run.
  let lastTick = 0;
  const advance = (now: number) => {
    let from = lastTick;
    // Work can finish after the nominal duration, so clamp integration to the
    // last bucket instead of assuming every timestamp falls inside the run.
    const end = Math.min(now, bucketCount * bucketMs);
    while (from < end) {
      const i = bucketIndex(from);
      const edge = Math.min(end, (i + 1) * bucketMs);
      if (edge <= from) break;
      const span = edge - from;
      for (const s of states.values()) busyArea[i]![s.svc.name]! += s.busy * span;
      from = edge;
    }
    lastTick = Math.max(lastTick, now);
  };

  const outcomes: Record<Outcome, number> = { ok: 0, error: 0, timeout: 0, rejected: 0, shed: 0 };
  let clientRequests = 0;
  let clientSucceeded = 0;
  const startedAt = new Map<CallState, number>();

  const capacityOf = (s: ServiceState) => Math.max(0, Math.floor(s.svc.concurrency * (capMul.get(s.svc.name) ?? 1)));

  // --- breakers and budgets ----------------------------------------------
  const breakerAllows = (k: string, call: Call, now: number): boolean => {
    const cfg = call.breaker;
    if (!cfg) return true;
    let b = breakers.get(k);
    if (!b) {
      b = { open: false, openedAt: 0, outcomes: [] };
      breakers.set(k, b);
    }
    if (!b.open) return true;
    if (now - b.openedAt < cfg.cooldown) return false;
    b.open = false;
    b.outcomes = [];
    return true;
  };

  const breakerRecord = (k: string, call: Call, now: number, ok: boolean) => {
    const cfg = call.breaker;
    if (!cfg) return;
    let b = breakers.get(k);
    if (!b) {
      b = { open: false, openedAt: 0, outcomes: [] };
      breakers.set(k, b);
    }
    b.outcomes.push({ t: now, ok });
    while (b.outcomes.length && now - b.outcomes[0]!.t > cfg.window) b.outcomes.shift();
    if (b.open || b.outcomes.length < cfg.minRequests) return;
    const failures = b.outcomes.reduce((n, o) => n + (o.ok ? 0 : 1), 0);
    if (failures / b.outcomes.length >= cfg.threshold) {
      b.open = true;
      b.openedAt = now;
    }
  };

  const budgetCap = (call: Call) => Math.max(1, (call.retryBudget ?? 0) * 10);
  const budgetAllows = (k: string, call: Call): boolean => {
    if (call.retryBudget === null) return true;
    return (budgets.get(k) ?? budgetCap(call)) >= 1;
  };
  const budgetCredit = (k: string, call: Call) => {
    if (call.retryBudget === null) return;
    budgets.set(k, Math.min(budgetCap(call), (budgets.get(k) ?? budgetCap(call)) + call.retryBudget));
  };
  const budgetSpend = (k: string, call: Call) => {
    if (call.retryBudget === null) return;
    budgets.set(k, Math.max(0, (budgets.get(k) ?? budgetCap(call)) - 1));
  };

  // --- lifecycle ----------------------------------------------------------
  const settle = (c: CallState, outcome: Outcome, now: number) => {
    if (c.settled) return;
    c.settled = true;
    breakerRecord(key(c.from, c.slot), c.call, now, outcome === 'ok');
    if (c.from === CLIENT) {
      outcomes[outcome]++;
      const i = bucketIndex(now);
      const b = buckets[i]!;
      b.completed++;
      if (outcome === 'ok') {
        b.succeeded++;
        clientSucceeded++;
      }
      const latency = now - (startedAt.get(c) ?? now);
      latencies[i]!.push(latency);
      allLatencies.push(latency);
      return;
    }
    const parent = c.parent!;
    if (outcome !== 'ok' && !c.call.optional) parent.failed = true;
    parent.pending--;
    if (parent.service.mode === 'sequential' && !parent.failed) {
      parent.next++;
      issueNext(parent, now);
      return;
    }
    if (parent.pending === 0) release(parent, now);
  };

  /** Report a failed attempt, retrying when the policy allows it. */
  const failAttempt = (c: CallState, outcome: Outcome, now: number) => {
    if (c.settled) return;
    const k = key(c.from, c.slot);
    breakerRecord(k, c.call, now, false);
    if (c.attemptNo < c.call.retries && budgetAllows(k, c.call)) {
      const base = c.call.backoff * Math.pow(c.call.backoffMultiplier, c.attemptNo);
      const delay = c.call.jitter > 0 ? base * (1 - c.call.jitter + c.call.jitter * rng.next()) : base;
      schedule({ time: now + delay, kind: 'retry', call: c });
      return;
    }
    settle(c, outcome, now);
  };

  const startAttempt = (c: CallState, now: number) => {
    c.attemptId = attemptSeq++;
    c.deadline = now + c.call.timeout;
    schedule({ time: now, kind: 'arrive', call: c, attemptId: c.attemptId });
    schedule({ time: c.deadline, kind: 'timeout', call: c, attemptId: c.attemptId });
  };

  const issueCall = (parent: Work, call: Call, slot: number, now: number) => {
    for (let f = 0; f < call.fanout; f++) {
      parent.pending++;
      const c: CallState = { from: parent.service.name, slot, call, parent, attemptNo: 0, settled: false, deadline: 0, attemptId: 0 };
      startAttempt(c, now);
    }
  };

  const issueNext = (w: Work, now: number) => {
    const s = w.service;
    if (s.mode === 'parallel') {
      s.calls.forEach((c, i) => {
        if (rng.next() <= c.probability) issueCall(w, c, i, now);
      });
      if (w.pending === 0) release(w, now);
      return;
    }
    while (w.next < s.calls.length) {
      const c = s.calls[w.next]!;
      if (rng.next() > c.probability) {
        w.next++;
        continue;
      }
      issueCall(w, c, w.next, now);
      return;
    }
    release(w, now);
  };

  const release = (w: Work, now: number) => {
    const s = states.get(w.service.name)!;
    advance(now);
    s.busy = Math.max(0, s.busy - 1);
    // Work whose caller already timed out or retried still consumed capacity,
    // but its result is discarded.
    if (w.call.attemptId === w.attemptId) settle(w.call, w.failed ? 'error' : 'ok', now);
    drain(s, now);
  };

  const beginWork = (s: ServiceState, w: Work, now: number) => {
    advance(now);
    s.busy++;
    const latency = rng.lognormal(s.svc.latency, s.svc.variability) * (latMul.get(s.svc.name) ?? 1);
    schedule({ time: now + latency, kind: 'local', work: w });
  };

  const drain = (s: ServiceState, now: number) => {
    while (s.queue.length && s.busy < capacityOf(s)) {
      const w = s.queue.shift()!;
      if (s.svc.dropExpired && (now > w.call.deadline || w.call.attemptId !== w.attemptId)) {
        s.stats.shed++;
        if (w.call.attemptId === w.attemptId) settle(w.call, 'shed', now);
        continue;
      }
      beginWork(s, w, now);
    }
  };

  const admit = (c: CallState, now: number) => {
    const s = states.get(c.call.to)!;
    const k = key(c.from, c.slot);
    s.stats.attempts++;
    if (c.attemptNo > 0) s.stats.retries++;
    else s.stats.originals++;
    const b = buckets[bucketIndex(now)]!;
    b.attempts[s.svc.name]! += 1;
    if (c.attemptNo === 0) {
      b.originals[s.svc.name]! += 1;
      budgetCredit(k, c.call);
    }

    if (!breakerAllows(k, c.call, now)) {
      s.stats.rejected++;
      failAttempt(c, 'rejected', now);
      return;
    }
    const errRate = errOverride.get(s.svc.name) ?? s.svc.errorRate;
    const failed = rng.next() < errRate;
    if (failed) s.stats.errors++;
    const w: Work = { call: c, attemptId: c.attemptId, service: s.svc, pending: 0, failed, next: 0, queuedAt: now };
    if (s.busy < capacityOf(s)) {
      beginWork(s, w, now);
      return;
    }
    if (s.queue.length >= s.svc.queue) {
      s.stats.rejected++;
      failAttempt(c, 'rejected', now);
      return;
    }
    s.queue.push(w);
    s.stats.peakQueue = Math.max(s.stats.peakQueue, s.queue.length);
  };

  const scheduleClient = (now: number) => {
    const rate = (t.client.rps * loadMul) / 1000;
    if (rate <= 0) return;
    const next = now + rng.exponential(rate);
    if (next < duration) schedule({ time: next, kind: 'client' });
  };

  t.simulation.faults.forEach((f, index) => {
    schedule({ time: f.start, kind: 'fault', index, on: true });
    schedule({ time: f.start + f.duration, kind: 'fault', index, on: false });
  });
  scheduleClient(0);

  let now = 0;
  let processed = 0;
  while (heap.size) {
    const e = heap.pop()!;
    now = e.time;
    if (++processed > MAX_EVENTS) throw new Error(`simulation exceeded the event budget at t=${now.toFixed(0)}ms after ${processed} events; shorten the run or lower rps`);
    if (now > duration * 3) {
      truncated = true;
      break;
    }
    switch (e.kind) {
      case 'client': {
        if (clientRequests >= maxRequests) {
          truncated = true;
          break;
        }
        clientRequests++;
        const call = t.client.call;
        for (let f = 0; f < call.fanout; f++) {
          const c: CallState = { from: CLIENT, slot: 0, call, parent: null, attemptNo: 0, settled: false, deadline: 0, attemptId: 0 };
          startedAt.set(c, now);
          startAttempt(c, now);
        }
        scheduleClient(now);
        break;
      }
      case 'arrive':
        if (!e.call.settled && e.call.attemptId === e.attemptId) admit(e.call, now);
        break;
      case 'local': {
        const w = e.work;
        if (w.service.calls.length === 0) release(w, now);
        else issueNext(w, now);
        break;
      }
      case 'timeout': {
        const c = e.call;
        if (c.settled || c.attemptId !== e.attemptId) break;
        states.get(c.call.to)!.stats.timedOut++;
        // The caller stops waiting for this attempt. The callee keeps working
        // unless it drops expired work, which is what sustains a retry storm.
        // Bump the attempt id so the abandoned work cannot settle the call.
        c.attemptId = attemptSeq++;
        failAttempt(c, 'timeout', now);
        break;
      }
      case 'retry': {
        const c = e.call;
        if (c.settled) break;
        const k = key(c.from, c.slot);
        if (!budgetAllows(k, c.call)) {
          settle(c, 'timeout', now);
          break;
        }
        budgetSpend(k, c.call);
        c.attemptNo++;
        startAttempt(c, now);
        break;
      }
      case 'fault': {
        const f = t.simulation.faults[e.index]!;
        if (f.service) {
          capMul.set(f.service, e.on ? f.capacity : 1);
          latMul.set(f.service, e.on ? f.latency : 1);
          errOverride.set(f.service, e.on ? f.errorRate : null);
          const s = states.get(f.service);
          if (s) drain(s, now);
        }
        loadMul = e.on ? f.load : 1;
        break;
      }
    }
  }
  advance(Math.min(Math.max(now, duration), duration));

  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    b.success = b.completed ? b.succeeded / b.completed : 1;
    let att = 0;
    let orig = 0;
    for (const n of states.keys()) {
      att += b.attempts[n]!;
      orig += b.originals[n]!;
    }
    b.amplification = orig ? att / orig : 1;
    b.p99 = percentile(latencies[i]!, 0.99);
    const span = Math.min(bucketMs, Math.max(1, duration - b.t));
    for (const s of states.values()) {
      b.utilization[s.svc.name] = Math.min(1, busyArea[i]![s.svc.name]! / span / Math.max(1, s.svc.concurrency));
    }
  }

  const services = [...states.values()].map((s) => ({
    ...s.stats,
    amplification: s.stats.originals ? s.stats.attempts / s.stats.originals : 1,
  }));
  const totalAttempts = services.reduce((n, s) => n + s.attempts, 0);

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
    timeline: buckets.filter((b) => b.t < duration),
    amplification: clientRequests ? totalAttempts / clientRequests : 1,
    truncated,
  };
}
