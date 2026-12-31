import { analyze } from './analyze.js';
import { CLIENT, type Call, type Service, type Topology } from './model.js';
import { ImportError } from './otlp.js';
import { parseOtlpMetrics, qualifyServices, type MetricPoint, type MetricSet } from './otlp-metrics.js';
import { LIMITS, formatDuration, parseTopology } from './parse.js';
import { renderImport, type ImportOptions, type ImportResult, type ImportedField, type Source } from './import.js';

const SERVER_DURATION = new Set([
  'http.server.request.duration', 'http.server.duration',
  'rpc.server.call.duration', 'rpc.server.duration',
]);
const CLIENT_DURATION = new Set([
  'http.client.request.duration', 'http.client.duration',
  'rpc.client.call.duration', 'rpc.client.duration',
  'db.client.operation.duration', 'db.client.duration',
]);
const POOL_LIMITS = new Set(['db.client.connection.limit', 'db.client.connection.max']);
const OCCUPANCY = new Set([
  'http.server.active_requests', 'http.client.active_requests',
  'jvm.executor.thread.count', 'jvm.executor.queue.size',
  'db.client.connection.count', 'db.client.connection.pending_requests',
]);

const DEFAULT_CALL: Omit<Call, 'to'> = {
  timeout: 1000, retries: 0, backoff: 0, backoffMultiplier: 2, jitter: 0, retryBudget: null, breaker: null, fanout: 1, probability: 1, optional: false,
};
const DEFAULT_RPS = 50;

const sig = (x: number, digits = 3) => Number(x.toPrecision(digits));
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const roundUp = (x: number) => {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(x, 1))) - 1);
  return Math.ceil(x / unit - 1e-9) * unit;
};
const countLabel = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Convert a duration sample into milliseconds. Null means the unit is not a duration loadwake knows. */
export function durationMs(value: number, unit: string, name: string): number | null {
  const u = unit.trim().toLowerCase();
  if (u === 's' || u === 'sec' || u === 'seconds') return value * 1000;
  if (u === 'ms' || u === 'millisecond' || u === 'milliseconds') return value;
  if (u === 'us' || u === 'µs' || u === 'microseconds') return value / 1000;
  if (u === 'ns' || u === 'nanoseconds') return value / 1e6;
  if (u) return null;
  if (name.endsWith('.request.duration') || name.endsWith('.call.duration') || name.endsWith('.operation.duration')) return value * 1000;
  if (name === 'http.server.duration' || name === 'http.client.duration' || name === 'rpc.server.duration' || name === 'rpc.client.duration' || name === 'db.client.duration') return value;
  return null;
}

const attr = (p: MetricPoint, ...keys: string[]) => {
  for (const k of keys) if (p.attrs[k] !== undefined) return String(p.attrs[k]);
  return undefined;
};

function failed(p: MetricPoint): boolean {
  const http = attr(p, 'http.response.status_code', 'http.status_code');
  if (http !== undefined && Number.isFinite(Number(http))) {
    const n = Number(http);
    if (n >= 400) return n >= 500 || n === 429 || n === 408;
  }
  if (attr(p, 'error.type')) return true;
  const rpc = attr(p, 'rpc.response.status_code', 'rpc.grpc.status_code', 'rpc.status_code');
  return rpc !== undefined && rpc !== '0' && rpc.toUpperCase() !== 'OK';
}

function destOf(p: MetricPoint): string | null {
  const named = attr(p, 'server.service.name', 'service.peer.name', 'peer.service');
  if (named) return named;
  const host = attr(p, 'server.address', 'net.peer.name');
  const port = attr(p, 'server.port', 'net.peer.port');
  if (host) return port ? `${host}:${port}` : host;
  const db = attr(p, 'db.system.name', 'db.system');
  if (db) {
    const ns = attr(p, 'db.namespace', 'db.name');
    return ns ? `${db}-${ns}` : db;
  }
  return attr(p, 'rpc.service') ?? null;
}

interface Agg {
  count: number;
  sumMs: number;
  errors: number;
  startNs: bigint | null;
  endNs: bigint;
}

const seriesKey = (p: MetricPoint) => `${p.service}\0${p.name}\0${JSON.stringify(p.attrs, Object.keys(p.attrs).sort())}`;

/**
 * One observation per series. Cumulative and unspecified single snapshots keep the
 * latest point. Delta series add their points. Several unspecified points are skipped.
 */
function aggregateDurations(points: MetricPoint[]): { bySeries: Map<string, Agg & { point: MetricPoint }>; skipped: number } {
  const groups = new Map<string, MetricPoint[]>();
  for (const p of points) {
    const key = seriesKey(p);
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
  }
  const bySeries = new Map<string, Agg & { point: MetricPoint }>();
  let skipped = 0;
  for (const [key, group] of groups) {
    group.sort((a, b) => (a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0));
    const tempo = group.find((p) => p.temporality !== 0)?.temporality ?? 0;
    let chosen: MetricPoint[];
    if (tempo === 2 || (tempo === 0 && group.length === 1)) chosen = [group[group.length - 1]!];
    else if (tempo === 1) chosen = group;
    else {
      skipped += group.length;
      continue;
    }
    const agg: Agg & { point: MetricPoint } = { count: 0, sumMs: 0, errors: 0, startNs: null, endNs: chosen[0]!.timeNs, point: chosen[0]! };
    for (const p of chosen) {
      if (p.count === null || p.count <= 0 || p.sum === null) continue;
      const mean = durationMs(p.sum / p.count, p.unit, p.name);
      if (mean === null) continue;
      agg.count += p.count;
      agg.sumMs += mean * p.count;
      if (failed(p)) agg.errors += p.count;
      if (p.startNs !== null && (agg.startNs === null || p.startNs < agg.startNs)) agg.startNs = p.startNs;
      if (p.timeNs > agg.endNs) agg.endNs = p.timeNs;
      agg.point = p;
    }
    if (agg.count > 0) bySeries.set(key, agg);
  }
  return { bySeries, skipped };
}

/** Latest recorded value of a gauge or cumulative up-down counter. */
function latestGauge(points: MetricPoint[]): number | null {
  if (!points.length) return null;
  const sorted = [...points].sort((a, b) => (a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0));
  const last = sorted[sorted.length - 1]!;
  if (last.temporality === 1) {
    const sum = sorted.reduce((a, p) => a + (p.value ?? 0), 0);
    return Number.isFinite(sum) ? sum : null;
  }
  return last.value;
}

function safeName(raw: string, used: Set<string>): string {
  let base = raw.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'service';
  if (base === CLIENT || base in Object.prototype) base = `${base}-service`;
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
  used.add(name);
  return name;
}

function canReach(outgoing: Map<string, string[]>, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const to of outgoing.get(id) ?? []) stack.push(to);
  }
  return false;
}

interface CallAgg {
  caller: string;
  callee: string;
  count: number;
  sumMs: number;
  errors: number;
}

/** Build a topology from parsed metric points. */
export function inferMetrics(set: MetricSet, opts: ImportOptions = {}): ImportResult {
  if (!set.points.length) throw new ImportError(set.malformed ? `all ${set.malformed} metric points have invalid timestamps or values` : 'the export contains no metric points');
  qualifyServices(set.points);

  const durationPoints = set.points.filter((p) => (SERVER_DURATION.has(p.name) || CLIENT_DURATION.has(p.name)) && (p.kind === 'histogram' || p.kind === 'exponentialHistogram' || p.kind === 'summary'));
  if (!durationPoints.length) {
    throw new ImportError('no request duration metrics found. loadwake reads http.server.request.duration, http.client.request.duration, rpc.server.call.duration, rpc.client.call.duration and db.client.operation.duration');
  }
  const { bySeries, skipped } = aggregateDurations(durationPoints);

  const server = new Map<string, Agg>();
  const rawCalls: { caller: string; dest: string; count: number; sumMs: number; errors: number }[] = [];
  const addresses = new Map<string, Set<string>>();
  const noteAddress = (key: string, service: string) => {
    let set = addresses.get(key);
    if (!set) addresses.set(key, (set = new Set()));
    set.add(service);
  };

  const add = (map: Map<string, Agg>, id: string, agg: Agg) => {
    const prev = map.get(id);
    if (!prev) map.set(id, { ...agg });
    else {
      prev.count += agg.count;
      prev.sumMs += agg.sumMs;
      prev.errors += agg.errors;
      if (agg.startNs !== null && (prev.startNs === null || agg.startNs < prev.startNs)) prev.startNs = agg.startNs;
      if (agg.endNs > prev.endNs) prev.endNs = agg.endNs;
    }
  };

  for (const agg of bySeries.values()) {
    const p = agg.point;
    if (SERVER_DURATION.has(p.name)) {
      add(server, p.service, agg);
      const host = attr(p, 'server.address');
      const port = attr(p, 'server.port');
      if (host) {
        noteAddress(host, p.service);
        if (port) noteAddress(`${host}:${port}`, p.service);
      }
    } else {
      const dest = destOf(p);
      if (dest) rawCalls.push({ caller: p.service, dest, count: agg.count, sumMs: agg.sumMs, errors: agg.errors });
    }
  }

  const known = new Set<string>([...server.keys(), ...rawCalls.map((c) => c.caller)]);
  const resolve = (dest: string): string => {
    if (known.has(dest)) return dest;
    const hit = addresses.get(dest);
    if (hit?.size === 1) return [...hit][0]!;
    const host = dest.replace(/:\d+$/, '');
    if (known.has(host)) return host;
    const label = host.split('.')[0]!;
    if ([...known].filter((n) => n === label || n.endsWith(`.${label}`) || n.split('.')[0] === label).length === 1) {
      return [...known].find((n) => n === label || n.split('.')[0] === label)!;
    }
    return dest;
  };

  const calls: CallAgg[] = [];
  const callIndex = new Map<string, CallAgg>();
  for (const c of rawCalls) {
    const callee = resolve(c.dest);
    const key = `${c.caller}\0${callee}`;
    const prev = callIndex.get(key);
    if (!prev) {
      const next = { caller: c.caller, callee, count: c.count, sumMs: c.sumMs, errors: c.errors };
      callIndex.set(key, next);
      calls.push(next);
    } else {
      prev.count += c.count;
      prev.sumMs += c.sumMs;
      prev.errors += c.errors;
    }
    known.add(callee);
  }

  const called = new Set(calls.map((c) => c.callee));
  const ranked = [...server.entries()].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
  let entry: string;
  if (opts.entry !== undefined) {
    if (!known.has(opts.entry)) throw new ImportError(`no metrics for "${opts.entry}". Services: ${[...known].sort().slice(0, 20).join(', ') || 'none'}`);
    entry = opts.entry;
  } else {
    const roots = ranked.filter(([name]) => !called.has(name));
    const pick = roots[0] ?? ranked[0];
    if (!pick) {
      // Only client metrics. The caller with the most calls is the entry if it is not itself a callee.
      const callers = new Map<string, number>();
      for (const c of calls) if (!called.has(c.caller)) callers.set(c.caller, (callers.get(c.caller) ?? 0) + c.count);
      const best = [...callers].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
      if (!best) throw new ImportError('no server request metrics found, so there is no service to receive client traffic');
      entry = best[0];
    } else entry = pick[0];
  }

  const outgoing = new Map<string, string[]>();
  for (const c of calls) {
    if (c.caller === c.callee) continue;
    const list = outgoing.get(c.caller) ?? [];
    if (!list.includes(c.callee)) list.push(c.callee);
    outgoing.set(c.caller, list);
  }
  const reachable = new Set<string>([entry]);
  const frontier = [entry];
  const dropped = new Set<string>();
  while (frontier.length) {
    const id = frontier.shift()!;
    for (const to of outgoing.get(id) ?? []) {
      if (reachable.has(to)) {
        if (canReach(outgoing, to, id)) dropped.add(`${id}\0${to}`);
        continue;
      }
      reachable.add(to);
      frontier.push(to);
    }
  }
  if (reachable.size > LIMITS.services) throw new ImportError(`${reachable.size} services are reachable from the entry, more than the limit of ${LIMITS.services}. Use --entry to import a smaller part`);

  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const id of [...reachable].sort()) names.set(id, safeName(id, used));
  // Entry keeps a stable place in comments; names are assigned in sorted order for determinism.
  const nameOf = (id: string) => names.get(id)!;

  const fields: ImportedField[] = [];
  const warnings: string[] = [];
  const mark = (path: (string | number)[], source: Source, note: string) => fields.push({ path, source, note });

  const entryServer = server.get(entry);
  const requests = entryServer?.count ?? calls.filter((c) => c.callee === entry).reduce((a, c) => a + c.count, 0);
  let windowMs = 0;
  if (entryServer?.startNs != null) windowMs = Number(entryServer.endNs - entryServer.startNs) / 1e6;
  else {
    let start: bigint | null = null;
    let end = 0n;
    for (const agg of bySeries.values()) {
      if (agg.startNs !== null && (start === null || agg.startNs < start)) start = agg.startNs;
      if (agg.endNs > end) end = agg.endNs;
    }
    if (start !== null) windowMs = Number(end - start) / 1e6;
  }

  const seen = `${countLabel(Math.round(requests), 'request')} over ${formatDuration(sig(Math.max(windowMs, 0)))}`;
  let rps = DEFAULT_RPS;
  if (opts.rps !== undefined) {
    rps = opts.rps;
    mark(['client', 'rps'], 'assumed', `set with --rps. The export shows ${seen}`);
  } else if (requests < 2 || windowMs < 1000) {
    mark(['client', 'rps'], 'assumed', `${seen} is too little to measure a rate`);
    warnings.push(`The export covers ${seen}, which is too little to measure a rate. Set client.rps or pass --rps.`);
  } else {
    rps = (requests * 1000) / windowMs;
    mark(['client', 'rps'], 'measured', seen);
  }
  rps = Math.max(0.1, sig(rps));
  if (requests > 0 && requests < 30) warnings.push(`Only ${countLabel(Math.round(requests), 'request')} to ${nameOf(entry)}. Latency is rough.`);

  const duration = clamp(Math.floor((LIMITS.requests * 0.75) / rps), 5, 60) * 1000;
  if ((rps * duration) / 1000 > LIMITS.requests) {
    throw new ImportError(`${rps} requests per second is more than loadwake can simulate. Pass a lower --rps and scale concurrency down by the same factor`);
  }

  const services: Record<string, Service> = {};
  const observed = new Map<string, number>();
  // Callers before callees so call indexes stay stable: walk reachable in BFS order from the entry.
  const order = [...reachable];
  for (const id of order) {
    const n = nameOf(id);
    const svc: Service = { name: n, concurrency: 20, queue: 200, latency: 20, variability: 0.3, errorRate: 0, dropExpired: false, mode: 'sequential', calls: [] };
    services[n] = svc;
    const inbound = server.get(id);
    const fromCallers = calls.filter((c) => c.callee === id);
    const parent = inbound?.count ?? fromCallers.reduce((a, c) => a + c.count, 0);
    const outs = calls
      .filter((c) => c.caller === id && reachable.has(c.callee) && !dropped.has(`${id}\0${c.callee}`))
      .sort((a, b) => (a.callee < b.callee ? -1 : 1));
    if (outs.length > LIMITS.calls) warnings.push(`${n} calls ${outs.length} services. Only the ${LIMITS.calls} busiest were kept.`);
    const kept = outs.length > LIMITS.calls ? [...outs].sort((a, b) => b.count - a.count).slice(0, LIMITS.calls) : outs;

    let downstreamMs = 0;
    kept.forEach((g, i) => {
      const path = ['services', n, 'calls', i];
      const call: Call = { ...DEFAULT_CALL, to: nameOf(g.callee) };
      const per = parent > 0 ? g.count / parent : 1;
      let fanout = Math.max(1, Math.round(per));
      if (per / fanout > 1.02) fanout = Math.ceil(per);
      call.fanout = Math.min(LIMITS.fanout, fanout);
      call.probability = Math.max(0.001, +Math.min(1, per / call.fanout).toFixed(3));
      const mean = g.sumMs / g.count;
      mark([...path, 'to'], 'measured', `${countLabel(Math.round(g.count), 'call')}, mean ${formatDuration(sig(mean))}`);
      if (call.fanout > 1) mark([...path, 'fanout'], 'inferred', `about ${sig(per, 2)} calls per request. Metrics cannot tell fan-out, repeats and retries apart`);
      if (call.probability < 1) mark([...path, 'probability'], 'measured', `${Math.round(g.count)} calls across ${Math.round(parent)} requests`);
      mark([...path, 'timeout'], 'assumed', 'metrics do not record the client timeout. Set the client timeout');
      if (parent > 0) downstreamMs += per * mean;
      svc.calls.push(call);
    });

    if (inbound && inbound.count > 0) {
      const serverMean = inbound.sumMs / inbound.count;
      observed.set(n, serverMean);
      if (svc.calls.length) {
        const local = serverMean - downstreamMs;
        if (local < 0.1) {
          svc.latency = 0.1;
          mark(['services', n, 'latency'], 'inferred', `server mean ${formatDuration(sig(serverMean))} is shorter than the downstream calls this service recorded, so local time is a floor`);
          warnings.push(`${n}: server duration is shorter than its recorded downstream calls. Local latency was set to 0.1ms.`);
        } else {
          svc.latency = clamp(sig(local), 0.1, 600_000);
          mark(['services', n, 'latency'], 'inferred', `server mean ${formatDuration(sig(serverMean))} minus downstream calls, assuming those calls ran one after another`);
        }
      } else {
        svc.latency = clamp(sig(serverMean), 0.1, 600_000);
        mark(['services', n, 'latency'], 'measured', `mean of ${countLabel(Math.round(inbound.count), 'server request')}`);
      }
      if (inbound.errors) {
        svc.errorRate = Math.max(1e-4, sig(inbound.errors / inbound.count));
        mark(['services', n, 'errorRate'], 'measured', `${Math.round(inbound.errors)} of ${Math.round(inbound.count)} server requests failed`);
      }
    } else if (fromCallers.length) {
      const nCalls = fromCallers.reduce((a, c) => a + c.count, 0);
      const sum = fromCallers.reduce((a, c) => a + c.sumMs, 0);
      const errors = fromCallers.reduce((a, c) => a + c.errors, 0);
      svc.latency = clamp(sig(sum / nCalls), 0.1, 600_000);
      observed.set(n, sum / nCalls);
      mark(['services', n, 'latency'], 'measured', `mean seen by callers, including the network, ${countLabel(Math.round(nCalls), 'call')}. ${n} sent no server duration metric`);
      if (errors) {
        svc.errorRate = Math.max(1e-4, sig(errors / nCalls));
        mark(['services', n, 'errorRate'], 'measured', `${Math.round(errors)} of ${Math.round(nCalls)} calls failed`);
      }
    } else {
      mark(['services', n, 'latency'], 'assumed', 'no duration metric for this service');
    }
  }

  const clientCall: Call = { ...DEFAULT_CALL, to: nameOf(entry) };
  mark(['client', 'call', 'to'], 'measured', `${countLabel(Math.round(requests), 'request')} into ${nameOf(entry)}`);
  mark(['client', 'call', 'timeout'], 'assumed', 'metrics do not record the client timeout. Set the client timeout');

  const topology: Topology = {
    name: nameOf(entry),
    description: `Imported from ${countLabel(set.points.length, 'metric point')} in an OpenTelemetry metrics export.`,
    client: { rps, call: clientCall },
    services,
    simulation: { duration, seed: opts.seed ?? 42, faults: [] },
    policy: { maxAmplification: 8, maxUtilization: 0.8, minRecovery: 0.95, failOn: 'error' },
  };

  const settled = new Set<string>();
  const settle = (call: Call) => {
    const s = services[call.to];
    if (!s) return;
    if (!settled.has(call.to)) {
      settled.add(call.to);
      s.calls.forEach(settle);
    }
    const inner = s.calls.map((c) => c.timeout);
    const below = s.latency + inner.reduce((a, b) => a + b, 0);
    const mean = observed.get(call.to) ?? s.latency;
    call.timeout = clamp(roundUp(Math.max(1000, 2 * mean, inner.length ? 1.2 * below : 0)), 1, 600_000);
  };
  settle(clientCall);

  applyRecordedLimits(set.points, topology, fields, warnings);

  const load = new Map(analyze(topology).services.map((s) => [s.name, s.offered]));
  for (const s of Object.values(services)) {
    if (!fields.some((f) => f.path.join('.') === `services.${s.name}.concurrency`)) {
      const busy = load.get(s.name) ?? 0;
      s.concurrency = clamp(Math.ceil(busy * 2), 20, 100_000);
      mark(['services', s.name, 'concurrency'], 'assumed', `set the worker or connection limit. This load keeps about ${sig(busy, 2)} busy`);
    }
    if (!fields.some((f) => f.path.join('.') === `services.${s.name}.queue`)) {
      s.queue = s.concurrency * 10;
      mark(['services', s.name, 'queue'], 'assumed', 'set the queue or backlog limit');
    }
  }

  if (skipped) warnings.push(`Skipped ${countLabel(skipped, 'duration point')} whose aggregation temporality was unspecified.`);
  if (set.malformed) warnings.push(`Skipped ${countLabel(set.malformed, 'metric point')} with a missing name, type or timestamp.`);
  if (set.truncated) warnings.push('The last line of the input was incomplete and was skipped.');
  for (const edge of dropped) {
    const [from, to] = edge.split('\0') as [string, string];
    warnings.push(`${nameOf(from)} calls back into ${nameOf(to)}. loadwake cannot model a cycle, so that call was left out.`);
  }
  const missed = [...known].filter((id) => !reachable.has(id));
  if (missed.length) warnings.push(`Left out ${missed.slice(0, 5).map((id) => names.get(id) ?? id).join(', ')} because they are not reached from ${nameOf(entry)}.`);
  if (set.points.some((p) => OCCUPANCY.has(p.name))) {
    warnings.push('The export records occupancy, such as active requests or the current queue size. Those readings are not limits, so concurrency and queue stay ASSUMED unless a limit metric is present.');
  }
  if (set.points.some((p) => p.name === 'db.client.connection.timeouts' || /time.?out|deadline/i.test(String(p.attrs['error.type'] ?? '')))) {
    warnings.push('The export records timeouts. A timeout count does not record the configured timeout, so timeouts stay ASSUMED.');
  }
  warnings.push('Metrics do not show retries, retry budgets, circuit breakers or jitter. Those stay at the loadwake defaults.');

  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  const result: ImportResult = {
    topology,
    fields: fields.map((f) => ({ ...f, note: clean(f.note) })),
    warnings: warnings.map(clean),
    stats: { spans: 0, traces: 0, duplicates: 0, malformed: set.malformed, requests: Math.round(requests), windowMs, points: set.points.length },
  };
  result.topology = parseTopology(renderImport(result));
  return result;
}

/**
 * Use a limit only when the export records the configured maximum.
 * Occupancy is ignored. Several executors on one service are not added together.
 */
export function applyRecordedLimits(points: MetricPoint[], topology: Topology, fields: ImportedField[], warnings: string[]): void {
  const mark = (path: (string | number)[], source: Source, note: string) => {
    const key = path.join('.');
    const i = fields.findIndex((f) => f.path.join('.') === key);
    if (i >= 0) fields.splice(i, 1);
    fields.push({ path, source, note });
  };

  for (const svc of Object.values(topology.services)) {
    const mine = points.filter((p) => p.service === svc.name || p.service.split('.').pop() === svc.name);
    const threadLimits = groupBy(mine.filter((p) => p.name === 'jvm.executor.thread.limit'), (p) => attr(p, 'jvm.executor.name') ?? '');
    if (threadLimits.size === 1) {
      const [exec, group] = [...threadLimits][0]!;
      const value = latestGauge(group);
      if (value !== null && value >= 1 && value <= 100_000 && Number.isFinite(value)) {
        svc.concurrency = Math.round(value);
        mark(['services', svc.name, 'concurrency'], 'measured', `jvm.executor.thread.limit${exec ? ` for ${exec}` : ''}`);
      }
    } else if (threadLimits.size > 1) {
      warnings.push(`${svc.name} records jvm.executor.thread.limit for ${threadLimits.size} executors. Concurrency stays ASSUMED because the export does not say which executor serves requests.`);
    }

    const queues = groupBy(mine.filter((p) => p.name === 'jvm.executor.queue.capacity'), (p) => attr(p, 'jvm.executor.name') ?? '');
    if (queues.size === 1) {
      const value = latestGauge([...queues.values()][0]!);
      if (value !== null && value >= 0 && value <= 1_000_000 && Number.isFinite(value)) {
        svc.queue = Math.round(value);
        mark(['services', svc.name, 'queue'], 'measured', 'jvm.executor.queue.capacity');
      }
    } else if (queues.size > 1) {
      warnings.push(`${svc.name} records jvm.executor.queue.capacity for ${queues.size} executors. Queue stays ASSUMED because the export does not say which executor serves requests.`);
    }
  }

  const pools = new Map<string, MetricPoint[]>();
  for (const p of points) {
    if (!POOL_LIMITS.has(p.name)) continue;
    const key = `${p.service}\0${p.name}\0${attr(p, 'db.client.connection.pool.name') ?? ''}\0${attr(p, 'server.address') ?? ''}\0${attr(p, 'server.port') ?? ''}`;
    const list = pools.get(key) ?? [];
    list.push(p);
    pools.set(key, list);
  }
  const toward = new Map<string, { limit: number; callers: string[]; metric: string }>();
  for (const group of pools.values()) {
    const p = group[0]!;
    const value = latestGauge(group);
    if (value === null || !(value >= 1)) continue;
    const dest = destOf(p) ?? attr(p, 'db.client.connection.pool.name');
    if (!dest) continue;
    const callee = matchService(topology, dest);
    if (!callee) continue;
    if (fields.some((f) => f.path.join('.') === `services.${callee}.concurrency` && f.source === 'measured')) continue;
    const prev = toward.get(callee);
    if (!prev) toward.set(callee, { limit: value, callers: [p.service], metric: p.name });
    else {
      prev.limit += value;
      if (!prev.callers.includes(p.service)) prev.callers.push(p.service);
    }
  }
  for (const [callee, info] of toward) {
    if (fields.some((f) => f.path.join('.') === `services.${callee}.concurrency` && f.source === 'measured')) continue;
    topology.services[callee]!.concurrency = clamp(Math.round(info.limit), 1, 100_000);
    mark(
      ['services', callee, 'concurrency'],
      'inferred',
      `${info.metric} recorded by ${info.callers.join(', ')}. This is the caller pool limit, not the callee's worker count`,
    );
  }
}

function groupBy(points: MetricPoint[], key: (p: MetricPoint) => string): Map<string, MetricPoint[]> {
  const out = new Map<string, MetricPoint[]>();
  for (const p of points) {
    const k = key(p);
    const list = out.get(k) ?? [];
    list.push(p);
    out.set(k, list);
  }
  return out;
}

function matchService(topology: Topology, dest: string): string | null {
  if (topology.services[dest]) return dest;
  const host = dest.replace(/:\d+$/, '');
  if (topology.services[host]) return host;
  const label = host.split('.')[0]!;
  const hits = Object.keys(topology.services).filter((n) => n === label || n.split('.')[0] === label || n.startsWith(`${label}.`) || host === n);
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * After a trace import, replace an assumed concurrency or queue only when metrics
 * record that limit. Latencies measured from spans stay as they are.
 */
export function overlayMetricLimits(result: ImportResult, points: MetricPoint[]): ImportResult {
  if (!points.length) return result;
  qualifyServices(points);
  const fields = result.fields.map((f) => ({ ...f, path: [...f.path] }));
  const warnings = [...result.warnings];
  const topology = structuredClone(result.topology);
  applyRecordedLimits(points, topology, fields, warnings);
  for (const svc of Object.values(topology.services)) {
    const queue = fields.find((f) => f.path.join('.') === `services.${svc.name}.queue`);
    const concurrency = fields.find((f) => f.path.join('.') === `services.${svc.name}.concurrency`);
    if (concurrency && concurrency.source !== 'assumed' && (!queue || queue.source === 'assumed')) {
      svc.queue = svc.concurrency * 10;
      const note = 'set the queue or backlog limit';
      if (queue) queue.note = note;
      else fields.push({ path: ['services', svc.name, 'queue'], source: 'assumed', note });
    }
  }
  if (points.some((p) => OCCUPANCY.has(p.name)) && !warnings.some((w) => w.includes('occupancy'))) {
    warnings.push('The export records occupancy, such as active requests or the current queue size. Those readings are not limits, so concurrency and queue stay ASSUMED unless a limit metric is present.');
  }
  const next: ImportResult = {
    topology,
    fields,
    warnings,
    stats: { ...result.stats, points: points.length },
  };
  next.topology = parseTopology(renderImport(next));
  return next;
}

/** Parse an OTLP metrics export and build a topology from it. */
export function importMetrics(input: string, opts: ImportOptions = {}): ImportResult {
  if (opts.sampling !== undefined) throw new ImportError('--sampling applies to traces, not to metrics');
  return inferMetrics(parseOtlpMetrics(input), opts);
}
