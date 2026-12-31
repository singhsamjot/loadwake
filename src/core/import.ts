import { isMap, parseDocument, Scalar } from 'yaml';
import { analyze } from './analyze.js';
import { CLIENT, type Call, type Service, type Topology } from './model.js';
import { ImportError, KIND, parseOtlp, type Span, type SpanSet } from './otlp.js';
import { LIMITS, formatDuration, parseTopology, serializeTopology } from './parse.js';

/**
 * Where an imported value came from. `measured` is computed from spans,
 * `inferred` is a judgement about what the spans mean, and `assumed` is a
 * placeholder for something traces do not record.
 */
export type Source = 'measured' | 'inferred' | 'assumed';

export interface ImportedField {
  path: (string | number)[];
  source: Source;
  note: string;
}

export interface ImportOptions {
  /** Service that receives client traffic. Defaults to the one with the most outside requests. */
  entry?: string;
  /** Client requests per second, when the export cannot show the real rate. */
  rps?: number;
  /** Share of traces that were kept, in (0, 1]. */
  sampling?: number;
  seed?: number;
}

export interface ImportStats {
  spans: number;
  traces: number;
  duplicates: number;
  malformed: number;
  /** Requests that reached the entry service from outside the topology. */
  requests: number;
  windowMs: number;
  /** Metric points read from the same export, when metrics were present. */
  points?: number;
}

export interface ImportResult {
  topology: Topology;
  fields: ImportedField[];
  warnings: string[];
  stats: ImportStats;
}

interface Node extends Span {
  parent: Node | null;
  children: Node[];
}

interface Attempt {
  callee: string;
  /** Span that times the attempt, on the caller's side when there is one. */
  span: Node;
  adjustedCount: number | null;
  failed: boolean;
  timedOut: boolean;
  resend: number;
}

/** One call as the caller sees it, across its retries. */
interface LogicalCall {
  caller: string | null;
  callee: string;
  attempts: Attempt[];
  start: number;
  end: number;
  /** At least one retry carried http.request.resend_count. */
  declared: boolean;
}

interface Request {
  span: Node;
  calls: LogicalCall[];
}

/** Repeated sequential calls become separate entries up to this many. */
const MAX_REPEATS = 5;
const DEFAULT_RPS = 50;

const isCall = (s: Span) => s.kind === KIND.client || s.kind === KIND.producer;
const isMessaging = (s: Span) => s.kind === KIND.producer || (s.kind === KIND.client && s.attrs['messaging.system'] !== undefined);
const text = (s: Span, ...keys: string[]) => {
  for (const k of keys) if (s.attrs[k] !== undefined) return String(s.attrs[k]);
  return undefined;
};
const number = (s: Span, ...keys: string[]) => {
  const v = text(s, ...keys);
  return v === undefined || !Number.isFinite(Number(v)) ? undefined : Number(v);
};

function failed(s: Span): boolean {
  // Client spans report every 4xx as an error, but only these suggest an unhealthy callee.
  const http = number(s, 'http.response.status_code', 'http.status_code');
  if (http !== undefined && http >= 400) return http >= 500 || http === 429 || http === 408;
  return s.error;
}

function timedOut(s: Span): boolean {
  if (!s.error) return false;
  if (text(s, 'rpc.grpc.status_code') === '4') return true;
  return /time[sd]?[\s_-]?out|deadline/i.test(`${text(s, 'error.type') ?? ''} ${s.message} ${text(s, 'rpc.response.status_code') ?? ''}`);
}

// --- statistics ------------------------------------------------------------

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function quantile(xs: number[], p: number): number {
  const sorted = Float64Array.from(xs).sort();
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

function variation(xs: number[]): number {
  const m = mean(xs);
  if (xs.length < 2 || m === 0) return 0;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1)) / m;
}

const sig = (x: number, digits = 3) => Number(x.toPrecision(digits));
const roundUp = (x: number) => {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(x)) - 1);
  return Math.ceil(x / unit - 1e-9) * unit;
};
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (x: number) => `${+(x * 100).toFixed(1)}%`;

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const xs = m.get(k);
  if (xs) xs.push(v);
  else m.set(k, [v]);
}

/** Time covered by the calls inside [from, to]. Expects calls sorted by start. */
function covered(calls: LogicalCall[], from: number, to: number): number {
  let total = 0;
  let reach = from;
  for (const c of calls) {
    const a = Math.max(c.start, reach);
    const b = Math.min(c.end, to);
    if (b > a) total += b - a;
    reach = Math.max(reach, b);
  }
  return total;
}

// --- span graph ------------------------------------------------------------

function link(spans: Span[]): Node[] {
  const nodes: Node[] = spans.map((s) => ({ ...s, parent: null, children: [] }));
  const traces = new Map<string, Map<string, Node>>();
  for (const n of nodes) {
    let t = traces.get(n.traceId);
    if (!t) traces.set(n.traceId, (t = new Map()));
    t.set(n.spanId, n);
  }
  for (const n of nodes) {
    n.parent = (n.parentId !== null && traces.get(n.traceId)!.get(n.parentId)) || null;
    n.parent?.children.push(n);
  }
  return nodes;
}

function address(s: Span): { host: string; key: string } | null {
  let host = text(s, 'server.address', 'net.peer.name');
  let port = text(s, 'server.port', 'net.peer.port');
  if (!host) {
    try {
      const url = new URL(text(s, 'url.full', 'http.url') ?? '');
      host = url.hostname;
      port = url.port || undefined;
    } catch {
      return null;
    }
  }
  return host ? { host, key: port ? `${host}:${port}` : host } : null;
}

const serviceId = (name: string) => `service ${name}`;
const peerId = (key: string) => `peer ${key}`;

/** Work out which service or uninstrumented dependency a client span talks to. */
class Peers {
  private readonly byAddress = new Map<string, Set<string>>();
  readonly labels = new Map<string, string>();

  constructor(nodes: Node[], private readonly services: Set<string>) {
    // An address that was seen reaching a service still names that service when
    // the server span is missing, which is what a timeout or refusal looks like.
    for (const n of nodes) {
      const remote = n.kind === KIND.client ? remoteChild(n) : undefined;
      const a = remote && address(n);
      if (!remote || !a) continue;
      let set = this.byAddress.get(a.key);
      if (!set) this.byAddress.set(a.key, (set = new Set()));
      set.add(remote.service);
    }
  }

  resolve(s: Span): string | null {
    const named = text(s, 'server.service.name', 'service.peer.name', 'peer.service');
    if (named) return this.services.has(named) ? serviceId(named) : this.peer(named, named);
    const a = address(s);
    const db = text(s, 'db.system.name', 'db.system');
    const system = db ?? text(s, 'gen_ai.provider.name');
    if (a) {
      const known = this.byAddress.get(a.key);
      if (known?.size === 1) return serviceId([...known][0]!);
      const label = a.host.split('.')[0]!;
      for (const name of db ? [] : [a.host, label]) if (this.services.has(name)) return serviceId(name);
      const opaque = /^[\d.]+$|:|^localhost$/.test(a.host);
      return this.peer(a.key, opaque && system ? `${system}-${a.host}` : a.host);
    }
    if (system) {
      const ns = text(s, 'db.namespace', 'db.name');
      const label = ns ? `${system}-${ns}` : system;
      return this.peer(label, label);
    }
    const rpc = text(s, 'rpc.service');
    return rpc ? this.peer(rpc, rpc) : null;
  }

  private peer(key: string, label: string): string {
    const id = peerId(key);
    if (!this.labels.has(id)) this.labels.set(id, label);
    return id;
  }
}

function remoteChild(n: Node): Node | undefined {
  let first: Node | undefined;
  for (const c of n.children) {
    if (c.service !== n.service && c.kind !== KIND.consumer && (!first || c.start < first.start)) first = c;
  }
  return first;
}

function sameOperation(a: Span, b: Span): boolean {
  if (a.name !== b.name) return false;
  const [x, y] = [text(a, 'url.full', 'http.url'), text(b, 'url.full', 'http.url')];
  return x === undefined || y === undefined || x === y;
}

const lastOf = (c: LogicalCall) => c.attempts[c.attempts.length - 1]!;

/** Join attempts into calls. An attempt is a retry only if the one before it failed. */
function groupCalls(caller: string | null, attempts: Attempt[]): LogicalCall[] {
  const calls: LogicalCall[] = [];
  attempts.sort((a, b) => a.span.start - b.span.start);
  // Only calls whose last attempt failed can still gain a retry.
  const open = new Map<string, LogicalCall[]>();
  for (const a of attempts) {
    const key = `${a.callee}\n${a.span.parentId ?? ''}`;
    const waiting = open.get(key) ?? [];
    // resend_count also counts redirects and authentication challenges, so it is not enough alone.
    let call = waiting
      .filter((c) => {
        const { span, resend } = lastOf(c);
        return span.end <= a.span.start && (a.resend > 0 ? resend < a.resend : sameOperation(span, a.span));
      })
      .at(-1);
    if (call) {
      call.attempts.push(a);
      call.end = a.span.end;
      call.declared ||= a.resend > 0;
      waiting.splice(waiting.indexOf(call), 1);
    } else {
      call = { caller, callee: a.callee, attempts: [a], start: a.span.start, end: a.span.end, declared: false };
      calls.push(call);
    }
    if (a.failed) push(open, key, call);
  }
  return calls;
}

interface Graph {
  requests: Map<string, Request[]>;
  peerAttempts: Map<string, Attempt[]>;
  /** Every call, including those from outside any traced request. */
  calls: LogicalCall[];
  labels: Map<string, string>;
  orphans: number;
  fragments: number;
  selfCalls: number;
  messaging: Set<string>;
  unresolved: Map<string, number>;
}

function buildGraph(set: SpanSet): Graph {
  const nodes = link(set.spans);
  const isEntry = (n: Node) => n.parent?.service !== n.service;
  // A client span with no parent is outside traffic, such as a browser or load generator.
  const isOutside = (n: Node) => isCall(n) && !n.parent;
  // Part of a request whose own span is missing. It cannot be counted as a request.
  const isFragment = (n: Node) => n.parentId !== null && !n.parent && n.kind !== KIND.server && n.kind !== KIND.consumer;
  const services = new Set<string>();
  for (const n of nodes) if (isEntry(n) && !isOutside(n) && !isFragment(n)) services.add(n.service);
  const peers = new Peers(nodes, services);

  const g: Graph = {
    requests: new Map(), peerAttempts: new Map(), calls: [], labels: peers.labels,
    orphans: 0, fragments: 0, selfCalls: 0, messaging: new Set(), unresolved: new Map(),
  };
  const claimed = new Set<Node>();

  /** Attempts made by the spans of one service below `root`. */
  const attemptsBelow = (root: Node): Attempt[] => {
    const local = [root];
    for (let i = 0; i < local.length; i++) for (const c of local[i]!.children) if (c.service === root.service) local.push(c);
    const out: Attempt[] = [];
    const add = (span: Node, callee: string, remote?: Node) =>
      out.push({
        callee,
        span,
        adjustedCount: (remote ?? span).adjustedCount,
        failed: failed(span),
        timedOut: timedOut(span),
        resend: number(span, 'http.request.resend_count', 'http.resend_count') ?? 0,
      });
    // Children come after their parents, so walking backwards sees inner calls first.
    const hasCall = new Set<Node>();
    for (let i = local.length - 1; i >= 0; i--) {
      const n = local[i]!;
      let found = n.children.some((c) => hasCall.has(c));
      if (isMessaging(n)) {
        g.messaging.add(`${n.service} -> ${text(n, 'messaging.system') ?? n.name}`);
      } else if (n.kind === KIND.client) {
        const remote = remoteChild(n);
        const self = n.children.some((c) => c.service === n.service && c.kind === KIND.server);
        for (const c of n.children) if (c.service !== n.service && c.kind !== KIND.consumer) claimed.add(c);
        if (remote) {
          add(n, serviceId(remote.service), remote);
          found = true;
        } else if (self) {
          g.selfCalls++;
        } else if (!found) {
          // A client span around other client spans is one logical call; the inner spans are its attempts.
          const callee = peers.resolve(n);
          if (callee && callee !== serviceId(n.service)) {
            add(n, callee);
            found = true;
          } else if (!callee) {
            const key = `${n.service}: ${n.name}`;
            g.unresolved.set(key, (g.unresolved.get(key) ?? 0) + 1);
          }
        }
      } else {
        // The caller has no client span, but the trace context still reached the callee.
        for (const c of n.children) {
          if (c.service === n.service || c.kind === KIND.consumer) continue;
          claimed.add(c);
          add(c, serviceId(c.service), c);
          found = true;
        }
      }
      if (found) hasCall.add(n);
    }
    return out;
  };

  for (const n of nodes) {
    if (!isEntry(n)) continue;
    const attempts = attemptsBelow(n);
    if (isFragment(n)) {
      g.fragments++;
      continue;
    }
    if (n.parentId !== null && !n.parent) g.orphans++;
    if (isOutside(n)) {
      g.calls.push(...groupCalls(null, attempts.filter((a) => a.callee.startsWith('service '))));
      continue;
    }
    const calls = groupCalls(serviceId(n.service), attempts);
    push(g.requests, serviceId(n.service), { span: n, calls });
    g.calls.push(...calls);
    for (const a of attempts) if (a.callee.startsWith('peer ')) push(g.peerAttempts, a.callee, a);
  }
  for (const [id, requests] of g.requests) {
    for (const { span } of requests) {
      if (claimed.has(span)) continue;
      const attempt: Attempt = { callee: id, span, adjustedCount: span.adjustedCount, failed: failed(span), timedOut: false, resend: 0 };
      g.calls.push({ caller: null, callee: id, attempts: [attempt], start: span.start, end: span.end, declared: false });
    }
  }
  return g;
}

/** Services reachable from the entry, and the calls that had to go because they loop back. */
function reach(g: Graph, entry: string): { depth: Map<string, number>; dropped: Set<string> } {
  const next = new Map<string, Set<string>>();
  for (const c of g.calls) {
    if (c.caller === null) continue;
    let s = next.get(c.caller);
    if (!s) next.set(c.caller, (s = new Set()));
    s.add(c.callee);
  }
  const depth = new Map([[entry, 0]]);
  for (const id of depth.keys()) for (const to of next.get(id) ?? []) if (!depth.has(to)) depth.set(to, depth.get(id)! + 1);

  const dropped = new Set<string>();
  const done = new Set<string>();
  const stack: { id: string; rest: string[] }[] = [];
  const onStack = new Set<string>();
  const enter = (id: string) => {
    onStack.add(id);
    stack.push({ id, rest: [...(next.get(id) ?? [])].sort((a, b) => depth.get(a)! - depth.get(b)!) });
  };
  enter(entry);
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    const to = top.rest.pop();
    if (to === undefined) {
      stack.pop();
      onStack.delete(top.id);
      done.add(top.id);
    } else if (onStack.has(to)) {
      dropped.add(`${top.id}\n${to}`);
    } else if (!done.has(to)) {
      enter(to);
    }
  }
  return { depth, dropped };
}

function names(ids: Iterable<string>, labels: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  // Traced services get first pick, so a dependency never takes their name.
  for (const id of [...ids].sort((a, b) => Number(b.startsWith('service ')) - Number(a.startsWith('service ')))) {
    const raw = labels.get(id) ?? id.slice(id.indexOf(' ') + 1);
    let base = raw.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'service';
    if (base === CLIENT || base in Object.prototype) base = `${base}-service`;
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
    used.add(name);
    out.set(id, name);
  }
  return out;
}

// --- inference -------------------------------------------------------------

const DEFAULT_CALL: Omit<Call, 'to'> = {
  timeout: 1000, retries: 0, backoff: 0, backoffMultiplier: 2, jitter: 0, retryBudget: null, breaker: null, fanout: 1, probability: 1, optional: false,
};

function entryId(g: Graph, wanted: string | undefined): { id: string; others: [string, number][] } {
  const outside = new Map<string, number>();
  for (const c of g.calls) if (c.caller === null) outside.set(c.callee, (outside.get(c.callee) ?? 0) + 1);
  const ranked = [...outside].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  let id: string;
  if (wanted !== undefined) {
    id = serviceId(wanted);
    if (!g.requests.has(id)) {
      const known = [...g.requests.keys()].map((k) => k.slice(8)).sort();
      throw new ImportError(`no requests to "${wanted}" in the export. Services: ${known.slice(0, 20).join(', ') || 'none'}`);
    }
  } else {
    if (!ranked.length) throw new ImportError('no server, consumer or root spans found, so there is no request to model');
    id = ranked[0]![0];
  }
  return { id, others: ranked.filter(([x]) => x !== id) };
}

/** Build a topology from parsed spans. */
export function inferTopology(set: SpanSet, opts: ImportOptions = {}): ImportResult {
  const g = buildGraph(set);
  const { id: entry, others } = entryId(g, opts.entry);
  const { depth, dropped } = reach(g, entry);
  if (depth.size > LIMITS.services) throw new ImportError(`${depth.size} services are reachable from the entry, more than the limit of ${LIMITS.services}. Use --entry to import a smaller part`);
  const name = names(depth.keys(), g.labels);
  const nameOf = (id: string) => name.get(id)!;
  const kept = (c: LogicalCall) => !dropped.has(`${c.caller}\n${c.callee}`);

  const fields: ImportedField[] = [];
  const warnings: string[] = [];
  const mark = (path: (string | number)[], source: Source, note: string) => fields.push({ path, source, note });

  const seenTimeout = new Set<Call>();
  /** p99 of the attempts behind each call. */
  const p99 = new Map<Call, number>();
  const describeCall = (c: Call, path: (string | number)[], calls: LogicalCall[]): Call => {
    const attempts = calls.flatMap((x) => x.attempts);
    const slow = quantile(attempts.map((a) => a.span.end - a.span.start), 0.99);
    p99.set(c, slow);
    mark([...path, 'to'], 'measured', `${count(calls.length, 'call')}, p99 ${formatDuration(sig(slow))} per attempt`);

    const chains = calls.filter((x) => x.attempts.length > 1);
    if (chains.length) {
      const most = chains.reduce((m, x) => Math.max(m, x.attempts.length - 1), 0);
      c.retries = Math.min(LIMITS.retries, most);
      const declared = chains.some((x) => x.declared);
      mark(
        [...path, 'retries'],
        declared ? 'measured' : 'inferred',
        `${count(chains.length, 'call')} retried, at most ${count(most, 'time')}${declared ? '' : ', judged from repeats of a failed call'}. The configured limit may be higher`,
      );
      const gap = (i: number) => chains.filter((x) => x.attempts.length > i + 1).map((x) => x.attempts[i + 1]!.span.start - x.attempts[i]!.span.end);
      const first = quantile(gap(0), 0.5);
      if (first >= 0.1) {
        c.backoff = Math.min(600_000, sig(first));
        mark([...path, 'backoff'], 'measured', 'median wait before the first retry, after any jitter');
      }
      const second = gap(1);
      if (second.length && first >= 0.1) {
        const growth = clamp(sig(quantile(second, 0.5) / first, 2), 1, 10);
        if (growth !== 2) {
          c.backoffMultiplier = growth;
          mark([...path, 'backoffMultiplier'], 'measured', `from ${count(second.length, 'second retry', 'second retries')}`);
        }
      }
    }

    const expired = attempts.filter((a) => a.timedOut).map((a) => a.span.end - a.span.start);
    if (expired.length) {
      const at = quantile(expired, 0.5);
      c.timeout = clamp(roundUp(at), 1, 600_000);
      seenTimeout.add(c);
      mark([...path, 'timeout'], 'assumed', `${count(expired.length, 'attempt')} ended in a timeout error after about ${formatDuration(sig(at))}. Check it against the client setting`);
    } else {
      mark([...path, 'timeout'], 'assumed', 'no timeout seen. Set the client timeout');
    }
    return c;
  };

  // --- client ---------------------------------------------------------------
  const incoming = g.calls.filter((c) => c.callee === entry && (c.caller === null || !depth.has(c.caller)) && !(c.caller === null && c.attempts[0]!.resend > 0));
  if (!incoming.length) throw new ImportError(`no requests reach "${nameOf(entry)}" from outside the services it calls`);
  let first = Infinity;
  let last = -Infinity;
  for (const c of incoming) {
    first = Math.min(first, c.start);
    last = Math.max(last, c.start);
  }
  const windowMs = last - first;
  const counts = incoming.map((c) => c.attempts[0]!.adjustedCount);
  const recorded = counts.every((x): x is number => x !== null);
  const seen = `${count(incoming.length, 'request')} over ${formatDuration(sig(windowMs))}`;
  let rps = DEFAULT_RPS;
  if (opts.rps !== undefined) {
    rps = opts.rps;
    mark(['client', 'rps'], 'assumed', `set with --rps. The export shows ${seen}`);
  } else if (incoming.length < 2 || windowMs < 1000) {
    mark(['client', 'rps'], 'assumed', `${seen} is too little to measure a rate`);
    warnings.push(`The export covers ${seen}, which is too little to measure a rate. Set client.rps or pass --rps.`);
  } else {
    const kept = opts.sampling ?? null;
    const weight = kept !== null ? incoming.length / kept : recorded ? counts.reduce((a, b) => a + b, 0) : incoming.length;
    rps = ((weight / incoming.length) * (incoming.length - 1) * 1000) / windowMs;
    const how = kept !== null ? `, scaled for ${percent(kept)} sampling` : recorded && weight > incoming.length ? ', scaled by the sampling threshold in tracestate' : '';
    mark(['client', 'rps'], 'measured', `${seen}${how}`);
    if (kept === null && !recorded) warnings.push('The export does not say whether traces were sampled. If they were, client.rps is too low: pass --sampling with the share kept, or --rps.');
  }
  rps = Math.max(0.1, sig(rps));
  if (incoming.length < 30) warnings.push(`Only ${count(incoming.length, 'request')} to ${nameOf(entry)}. Latency and probabilities are rough.`);

  // Long runs of heavy traffic exceed the simulator's request cap, so shorten them.
  const duration = clamp(Math.floor((LIMITS.requests * 0.75) / rps), 5, 60) * 1000;
  if ((rps * duration) / 1000 > LIMITS.requests) {
    throw new ImportError(`${rps} requests per second is more than loadwake can simulate. Pass a lower --rps and scale concurrency down by the same factor`);
  }

  // --- services -------------------------------------------------------------
  const services: Record<string, Service> = {};
  for (const id of depth.keys()) {
    const n = nameOf(id);
    const at = ['services', n];
    const svc: Service = { name: n, concurrency: 20, queue: 200, latency: 20, variability: 0.3, errorRate: 0, dropExpired: false, mode: 'sequential', calls: [] };
    services[n] = svc;
    const requests = g.requests.get(id) ?? [];

    let samples: number[];
    let errors: number;
    let total: number;
    let what: string;
    if (requests.length) {
      const good = requests.filter((r) => !failed(r.span));
      const used = good.length ? good : requests;
      samples = used.map((r) => r.span.end - r.span.start - covered(r.calls.filter(kept), r.span.start, r.span.end));
      // An error with a failed call below it was passed on, not caused here.
      errors = requests.filter((r) => failed(r.span) && !r.calls.some((c) => lastOf(c).failed)).length;
      total = requests.length;
      what = `mean time outside downstream calls, ${count(used.length, 'request')}`;
    } else {
      const attempts = g.peerAttempts.get(id)!;
      const good = attempts.filter((a) => !a.failed);
      samples = (good.length ? good : attempts).map((a) => a.span.end - a.span.start);
      errors = attempts.filter((a) => a.failed && !a.timedOut).length;
      total = attempts.length;
      what = `mean seen by callers, including the network, ${count(samples.length, 'call')}. ${n} sent no spans`;
    }
    svc.latency = clamp(sig(mean(samples)), 0.1, 600_000);
    mark([...at, 'latency'], 'measured', what);
    if (samples.length >= 10) {
      svc.variability = +clamp(variation(samples), 0, 3).toFixed(2);
      mark([...at, 'variability'], 'measured', 'coefficient of variation of the same samples');
    }
    if (errors) {
      svc.errorRate = Math.max(1e-4, sig(errors / total));
      mark([...at, 'errorRate'], 'measured', `${errors} of ${total} failed on their own`);
    }

    // --- calls out of this service ---
    const byCallee = new Map<string, LogicalCall[]>();
    const groups = new Map<string, { size: number; requests: number; offset: number }[]>();
    let mixed = 0;
    let overlapping = 0;
    for (const r of requests) {
      const mine = new Map<string, LogicalCall[]>();
      let reachEnd = -Infinity;
      let reachBy = '';
      let overlap = false;
      for (const c of r.calls) {
        if (!kept(c)) continue;
        push(mine, c.callee, c);
        push(byCallee, c.callee, c);
        if (c.start < reachEnd && c.callee !== reachBy) overlap = true;
        if (c.end > reachEnd) {
          reachEnd = c.end;
          reachBy = c.callee;
        }
      }
      if (mine.size > 1) {
        mixed++;
        if (overlap) overlapping++;
      }
      for (const [callee, calls] of mine) {
        let g2 = groups.get(callee);
        if (!g2) groups.set(callee, (g2 = []));
        let j = -1;
        let end = -Infinity;
        for (const c of calls) {
          // Calls that overlap were issued together. A gap starts another round.
          if (c.start >= end) {
            j++;
            g2[j] ??= { size: 0, requests: 0, offset: 0 };
            g2[j]!.requests++;
            g2[j]!.offset += c.start - r.span.start;
          }
          g2[j]!.size++;
          end = Math.max(end, c.end);
        }
      }
    }
    if (mixed && overlapping * 2 > mixed) {
      svc.mode = 'parallel';
      mark([...at, 'mode'], 'inferred', `calls to different services overlapped in ${overlapping} of ${mixed} requests`);
    }

    let planned: { callee: string; size: number; requests: number; offset: number; folded: boolean; repeat: number }[] = [];
    const fold = (callee: string, gs: { size: number; requests: number; offset: number }[]) => ({
      callee, size: gs.reduce((a, x) => a + x.size, 0), requests: gs[0]!.requests, offset: gs[0]!.offset, folded: gs.length > 1, repeat: 0,
    });
    for (const [callee, gs] of groups) {
      if (gs.length > MAX_REPEATS) planned.push(fold(callee, gs));
      else gs.forEach((x, i) => planned.push({ callee, ...x, folded: false, repeat: i }));
    }
    if (planned.length > LIMITS.calls) planned = [...groups].map(([callee, gs]) => fold(callee, gs));
    if (planned.length > LIMITS.calls) {
      warnings.push(`${n} calls ${planned.length} services. Only the ${LIMITS.calls} busiest were kept.`);
      planned = planned.sort((a, b) => b.size - a.size).slice(0, LIMITS.calls);
    }
    planned.sort((a, b) => a.offset / a.requests - b.offset / b.requests);

    planned.forEach((p, i) => {
      const path = [...at, 'calls', i];
      const call = describeCall({ ...DEFAULT_CALL, to: nameOf(p.callee) }, path, byCallee.get(p.callee)!);
      // Pick fan-out and probability so that their product keeps the observed call rate.
      const perRequest = p.size / requests.length;
      let fanout = Math.max(1, Math.round(p.size / p.requests));
      if (perRequest / fanout > 1.02) fanout = Math.ceil(perRequest);
      call.fanout = Math.min(LIMITS.fanout, fanout);
      call.probability = Math.max(0.001, +Math.min(1, perRequest / call.fanout).toFixed(3));
      if (fanout > LIMITS.fanout) warnings.push(`${n} makes about ${fanout} calls to ${call.to} per request. fanout was capped at ${LIMITS.fanout}, which understates the load.`);
      if (p.folded) warnings.push(`${n} calls ${call.to} repeatedly, one after another. They are imported as one concurrent fanout, which keeps the load but understates latency.`);
      if (call.fanout > 1) {
        mark([...path, 'fanout'], p.folded ? 'inferred' : 'measured', p.folded ? 'sequential calls folded together' : `about ${sig(p.size / p.requests, 2)} overlapping calls per calling request`);
      }
      if (call.probability < 1) {
        const which = p.repeat ? `another round of calls in ${p.requests}` : `called in ${p.requests}`;
        mark([...path, 'probability'], 'measured', `${which} of ${requests.length} requests`);
      }
      const lost = requests.filter((r) => r.calls.some((c) => c.callee === p.callee && lastOf(c).failed));
      if (lost.length >= 3 && lost.every((r) => !failed(r.span))) {
        call.optional = true;
        mark([...path, 'optional'], 'inferred', `${lost.length} requests succeeded although this call failed`);
      }
      svc.calls.push(call);
    });
  }

  const clientCall = describeCall({ ...DEFAULT_CALL, to: nameOf(entry) }, ['client', 'call'], incoming);
  const resent = g.calls.filter((c) => c.caller === null && c.callee === entry).reduce((m, c) => Math.max(m, c.attempts[0]!.resend), 0);
  if (resent > clientCall.retries) {
    clientCall.retries = Math.min(LIMITS.retries, resent);
    mark(['client', 'call', 'retries'], 'inferred', `highest http.request.resend_count on calls with no parent span. Redirects count too`);
  }

  const topology: Topology = {
    name: nameOf(entry),
    description: `Imported from ${count(set.spans.length, 'span')} in ${count(set.traces, 'OpenTelemetry trace')}.`,
    client: { rps, call: clientCall },
    services,
    simulation: { duration, seed: opts.seed ?? 42, faults: [] },
    policy: { maxAmplification: 8, maxUtilization: 0.8, minRecovery: 0.95, failOn: 'error' },
  };

  // --- placeholders ----------------------------------------------------------
  // Timeouts leave room for the ones below them, so findings about placeholder
  // values do not drown out findings about measured ones.
  const settled = new Set<string>();
  const settle = (call: Call) => {
    const s = services[call.to]!;
    if (!settled.has(call.to)) {
      settled.add(call.to);
      s.calls.forEach(settle);
    }
    if (seenTimeout.has(call)) return;
    const inner = s.calls.filter((c) => !c.optional).map((c) => c.timeout);
    const below = s.latency + (s.mode === 'parallel' ? Math.max(0, ...inner) : inner.reduce((a, b) => a + b, 0));
    call.timeout = clamp(roundUp(Math.max(1000, 2 * p99.get(call)!, inner.length ? 1.2 * below : 0)), 1, 600_000);
  };
  settle(clientCall);

  const load = new Map(analyze(topology).services.map((s) => [s.name, s.offered]));
  for (const s of Object.values(services)) {
    const busy = load.get(s.name) ?? 0;
    s.concurrency = clamp(Math.ceil(busy * 2), 20, 100_000);
    s.queue = s.concurrency * 10;
    mark(['services', s.name, 'concurrency'], 'assumed', `set the worker or connection limit. This load keeps about ${sig(busy, 2)} busy`);
    mark(['services', s.name, 'queue'], 'assumed', 'set the queue or backlog limit');
  }

  // --- what was left out ------------------------------------------------------
  const inside = (id: string) => depth.has(id);
  const elsewhere = others.filter(([id]) => !inside(id));
  if (elsewhere.length) {
    const total = incoming.length + elsewhere.reduce((a, [, n]) => a + n, 0);
    const listed = elsewhere.slice(0, 5).map(([id, n]) => `${id.slice(8)} (${n})`).join(', ');
    warnings.push(`Only traffic entering at ${nameOf(entry)} was imported, ${percent(incoming.length / total)} of outside requests. Other entry points: ${listed}. Use --entry to import one, and note that load they put on shared services is missing here.`);
  }
  const extra = others.filter(([id]) => inside(id));
  if (extra.length) warnings.push(`Outside traffic also reaches ${extra.slice(0, 5).map(([id, n]) => `${nameOf(id)} (${n})`).join(', ')} directly. That load is not in the topology.`);
  for (const edge of dropped) {
    const [from, to] = edge.split('\n') as [string, string];
    warnings.push(`${nameOf(from)} calls back into ${nameOf(to)}. loadwake cannot model a cycle, so that call counts as local time in ${nameOf(from)}.`);
  }
  if (g.messaging.size) warnings.push(`Asynchronous messaging is not modelled and was skipped: ${[...g.messaging].slice(0, 5).join(', ')}.`);
  if (g.selfCalls) warnings.push(`Counted ${count(g.selfCalls, 'call')} from a service to itself as local time.`);
  if (g.unresolved.size) {
    const n = [...g.unresolved.values()].reduce((a, b) => a + b, 0);
    warnings.push(`Counted ${count(n, 'client span')} without a target address as local time, for example ${[...g.unresolved.keys()][0]}.`);
  }
  if (g.orphans) warnings.push(`Counted ${count(g.orphans, 'request')} as outside traffic because the caller is not in the export.`);
  if (g.fragments) warnings.push(`Skipped ${count(g.fragments, 'partial request')} with a missing parent span.`);
  if (set.malformed) warnings.push(`Skipped ${count(set.malformed, 'span')} with invalid IDs or timestamps.`);
  if (set.truncated) warnings.push('The last line of the input was incomplete and was skipped.');
  if ([...g.requests.keys()].some((id) => inside(id) && id.startsWith('service unknown_service'))) warnings.push('Some spans have no service.name and were grouped as unknown_service.');

  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  const result: ImportResult = {
    topology,
    fields: fields.map((f) => ({ ...f, note: clean(f.note) })),
    warnings: warnings.map(clean),
    stats: { spans: set.spans.length, traces: set.traces, duplicates: set.duplicates, malformed: set.malformed, requests: incoming.length, windowMs },
  };
  // The written file is the contract, so return exactly what it parses to.
  result.topology = parseTopology(renderImport(result));
  return result;
}

const TAG: Record<Source, string> = { measured: 'measured', inferred: 'inferred', assumed: 'ASSUMED' };

/** Write an imported topology as YAML, with the source of each value in a comment. */
export function renderImport(r: ImportResult): string {
  const doc = parseDocument(serializeTopology(r.topology));
  for (const f of r.fields) {
    const node = doc.getIn(f.path, true);
    if (node instanceof Scalar) node.comment = ` ${TAG[f.source]}: ${f.note}`;
  }
  const fromMetrics = (r.stats.points ?? 0) > 0 && r.stats.spans === 0;
  doc.commentBefore = [
    ' Written by loadwake import. The comment on each value says where it came from:',
    fromMetrics ? '   measured  computed from metrics' : '   measured  computed from spans',
    fromMetrics ? '   inferred  a judgement about what the metrics mean' : '   inferred  a judgement about what the spans mean',
    fromMetrics
      ? '   ASSUMED   a placeholder. The export does not record it, so replace it before trusting a verdict'
      : '   ASSUMED   a placeholder. Traces do not record it, so replace it before trusting a verdict',
    fromMetrics
      ? ' Metrics also do not show retryBudget, breaker, jitter or dropExpired. They are'
      : ' Traces also do not show retryBudget, breaker, jitter or dropExpired. They are',
    ' left at the loadwake defaults, which means off.',
    ...(r.warnings.length ? ['', ' Notes from this import:', ...r.warnings.map((w) => ` - ${w}`)] : []),
  ].join('\n');

  const sim = doc.get('simulation', true);
  if (isMap(sim) && !r.topology.simulation.faults.length) {
    const deepest = Object.keys(r.topology.services).at(-1)!;
    const span = formatDuration(r.topology.simulation.duration * 0.2);
    const pair = sim.items.find((p) => p.key instanceof Scalar && p.key.value === 'faults');
    if (pair) {
      (pair.key as Scalar).commentBefore = [
        ' ASSUMED: no fault. Add one to test recovery, for example:',
        ` - { service: ${deepest}, start: ${span}, duration: ${span}, capacity: 0.2, latency: 4 }`,
      ].join('\n');
    }
  }
  return doc.toString({ lineWidth: 0 });
}

/** Parse an OTLP JSON export and build a topology from it. */
export function importTraces(input: string, opts: ImportOptions = {}): ImportResult {
  return inferTopology(parseOtlp(input), opts);
}
