import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { importTraces, renderImport, type ImportResult } from '../src/core/import.js';
import { adjustedCount, ImportError, parseOtlp } from '../src/core/otlp.js';
import { parseTopology } from '../src/core/parse.js';
import { analyze, simulate } from '../src/index.js';

const FIXTURE = 'examples/traces/checkout.jsonl';
const SERVER = 2;
const CLIENT = 3;
const PRODUCER = 4;
const CONSUMER = 5;

interface SpanInput {
  trace: number;
  id: number;
  parent?: number;
  service: string;
  kind?: number;
  name?: string;
  /** Milliseconds. */
  at: number;
  for: number;
  error?: boolean;
  message?: string;
  attrs?: Record<string, string | number>;
  traceState?: string;
}

const T0 = 1_798_600_000_000_000_000n;
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
const time = (ms: number) => String(T0 + BigInt(Math.round(ms * 1e6)));

function otlp(spans: SpanInput[]) {
  return {
    resourceSpans: spans.map((s) => ({
      resource: { attributes: [{ key: 'service.name', value: { stringValue: s.service } }] },
      scopeSpans: [{
        spans: [{
          traceId: hex(s.trace, 32),
          spanId: hex(s.id, 16),
          ...(s.parent ? { parentSpanId: hex(s.parent, 16) } : {}),
          ...(s.traceState ? { traceState: s.traceState } : {}),
          name: s.name ?? 'GET',
          kind: s.kind ?? SERVER,
          startTimeUnixNano: time(s.at),
          endTimeUnixNano: time(s.at + s.for),
          attributes: Object.entries(s.attrs ?? {}).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } })),
          status: s.error ? { code: 2, message: s.message ?? '' } : {},
        }],
      }],
    })),
  };
}

/** Repeat one request shape as `n` traces, 100ms apart. */
const repeat = (n: number, shape: (i: number) => Omit<SpanInput, 'trace'>[]) =>
  Array.from({ length: n }, (_, i) => shape(i).map((s) => ({ ...s, trace: i + 1, at: s.at + i * 100 }))).flat();
const load = (spans: SpanInput[], opts = {}) => importTraces(JSON.stringify(otlp(spans)), opts);
const field = (r: ImportResult, path: string) => r.fields.find((f) => f.path.join('.') === path);
const notes = (r: ImportResult) => r.warnings.join('\n');

const DB = { 'db.system.name': 'postgresql', 'server.address': 'db.internal', 'server.port': 5432 };
const http = (host: string, status: number, extra = {}) => ({ 'server.address': host, 'http.response.status_code': status, ...extra });

describe('importing a capture from the OpenTelemetry JS SDK', () => {
  const r = importTraces(readFileSync(FIXTURE, 'utf8'));
  const { services } = r.topology;

  it('recovers the call graph, including dependencies that sent no spans', () => {
    const edges = Object.values(services).flatMap((s) => s.calls.map((c) => `${s.name}>${c.to}`));
    expect(edges.sort()).toEqual(['api>orders', 'api>payments', 'orders>inventory', 'orders>orders-db.shop.internal', 'payments>card-processor.shop.internal']);
    expect(r.topology.client.call.to).toBe('api');
  });

  // The services sleep for known times, so these are checks against ground truth.
  it('recovers rate, local latency, fan-out and retries', () => {
    expect(r.topology.client.rps).toBeCloseTo(4, 0);
    expect(services.api!.latency).toBeGreaterThan(7);
    expect(services.api!.latency).toBeLessThan(13);
    expect(services['card-processor.shop.internal']!.latency).toBeGreaterThan(58);
    expect(services['card-processor.shop.internal']!.latency).toBeLessThan(70);
    expect(services['card-processor.shop.internal']!.errorRate).toBeCloseTo(5 / 45, 2);
    expect(services.payments!.errorRate).toBe(0);
    expect(services.orders!.calls.find((c) => c.to === 'inventory')!.fanout).toBe(3);
    const charge = services.payments!.calls[0]!;
    expect(charge.retries).toBe(2);
    expect(charge.backoff).toBeGreaterThan(38);
    expect(charge.backoff).toBeLessThan(48);
    expect(field(r, 'services.payments.calls.0.retries')!.source).toBe('inferred');
  });

  it('marks every value traces cannot show as assumed', () => {
    const yaml = renderImport(r);
    for (const line of yaml.split('\n')) if (/^\s+(concurrency|queue|timeout):/.test(line)) expect(line).toContain('# ASSUMED:');
    for (const f of r.fields) {
      if (['concurrency', 'queue', 'timeout'].includes(String(f.path.at(-1)))) expect(f.source).toBe('assumed');
    }
  });

  it('writes a file that parses back to the same topology and simulates', () => {
    const t = parseTopology(renderImport(r));
    expect(t).toEqual(r.topology);
    expect(simulate(t).client.success).toBeGreaterThan(0.95);
    expect(analyze(t).findings.filter((f) => f.id.startsWith('timeout'))).toEqual([]);
  });
});

describe('reading OTLP JSON', () => {
  const one = otlp([{ trace: 1, id: 1, service: 'a', at: 0, for: 5 }]);
  const span = () => structuredClone(one.resourceSpans[0]!.scopeSpans[0]!.spans[0]!) as Record<string, unknown>;
  const wrap = (...spans: unknown[]) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });

  it('accepts JSON Lines, blank lines and other signals mixed in', () => {
    const two = otlp([{ trace: 2, id: 2, service: 'a', at: 10, for: 5 }]);
    const set = parseOtlp(`\ufeff${JSON.stringify(one)}\n\n{"resourceMetrics":[]}\r\n${JSON.stringify(two)}\n`);
    expect(set.spans).toHaveLength(2);
    expect(set.traces).toBe(2);
  });

  it('keeps sub-millisecond precision on nanosecond timestamps', () => {
    const s = parseOtlp(wrap(span(), { ...span(), spanId: hex(2, 16), startTimeUnixNano: String(T0 + 1500n), endTimeUnixNano: String(T0 + 2500n) })).spans[1]!;
    expect(s.start).toBeCloseTo(0.0015, 9);
    expect(s.end - s.start).toBeCloseTo(0.001, 9);
  });

  it('matches hex IDs in any case and drops resent spans', () => {
    const upper = { ...span(), traceId: 'ABCDEF'.padStart(32, '0'), spanId: 'AB'.padStart(16, '0') };
    const child = { ...span(), traceId: 'abcdef'.padStart(32, '0'), spanId: hex(9, 16), parentSpanId: 'ab'.padStart(16, '0') };
    const set = parseOtlp(wrap(upper, child, upper));
    expect(set.spans[1]!.parentId).toBe(set.spans[0]!.spanId);
    expect(set.duplicates).toBe(1);
  });

  it('skips spans with bad IDs or timestamps', () => {
    const set = parseOtlp(wrap(span(), { ...span(), traceId: '0'.repeat(32) }, { ...span(), spanId: 'xyz' }, { ...span(), spanId: hex(3, 16), endTimeUnixNano: '1' }, { ...span(), spanId: hex(4, 16), startTimeUnixNano: 'soon' }));
    expect(set.spans).toHaveLength(1);
    expect(set.malformed).toBe(4);
  });

  it('tolerates a cut-off last line but not a broken one in the middle', () => {
    const line = JSON.stringify(one);
    expect(parseOtlp(`${line}\n${line.slice(0, 40)}`).truncated).toBe(true);
    expect(() => parseOtlp(`${line}\n{oops\n${line}`)).toThrow(/line 2/);
  });

  it('names other formats instead of failing vaguely', () => {
    expect(() => parseOtlp('{"data":[{"traceID":"1","spans":[],"processes":{}}]}')).toThrow(/Jaeger/);
    expect(() => parseOtlp('[{"traceId":"1","id":"2"}]')).toThrow(/Zipkin/);
    expect(() => parseOtlp('{"batches":[]}')).toThrow(/Tempo/);
    expect(() => parseOtlp('name: checkout')).toThrow(ImportError);
    expect(() => parseOtlp('  ')).toThrow(/empty/);
    expect(() => parseOtlp('{"resourceSpans":[]}')).toThrow(/no spans/);
  });

  it('qualifies a service name used in two namespaces', () => {
    const rs = (ns: string, id: number) => ({
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }, { key: 'service.namespace', value: { stringValue: ns } }] },
      scopeSpans: [{ spans: [{ ...span(), spanId: hex(id, 16) }] }],
    });
    const set = parseOtlp(JSON.stringify({ resourceSpans: [rs('shop', 1), rs('billing', 2)] }));
    expect(set.spans.map((s) => s.service)).toEqual(['shop.api', 'billing.api']);
  });

  it('reads the sampling threshold from tracestate', () => {
    expect(adjustedCount('ot=th:0')).toBe(1);
    expect(adjustedCount('vendor=x, ot=rv:1234;th:8')).toBe(2);
    expect(adjustedCount('ot=th:c')).toBe(4);
    expect(adjustedCount('vendor=x')).toBeNull();
    expect(adjustedCount(undefined)).toBeNull();
  });
});

describe('retries', () => {
  const attempts = (list: { status: number; attrs?: Record<string, string | number>; name?: string }[]) =>
    load(repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 90 },
      ...list.map((a, i) => ({ id: 10 + i, parent: 1, service: 'api', kind: CLIENT, name: a.name ?? 'GET', at: 5 + i * 20, for: 10, error: a.status >= 400, attrs: http('dep', a.status, a.attrs) })),
    ])).topology.services.api!.calls;

  it('counts a resend after a failure', () => {
    const [call, ...rest] = attempts([{ status: 503 }, { status: 503, attrs: { 'http.request.resend_count': 1 } }, { status: 200, attrs: { 'http.request.resend_count': 2 } }]);
    expect(rest).toEqual([]);
    expect(call).toMatchObject({ to: 'dep', retries: 2, backoff: 10, backoffMultiplier: 1, probability: 1 });
  });

  it('does not count redirects or authentication challenges, which also set resend_count', () => {
    for (const status of [302, 401]) {
      const calls = attempts([{ status }, { status: 200, attrs: { 'http.request.resend_count': 1 } }]);
      expect(calls.map((c) => c.retries)).toEqual([0, 0]);
    }
  });

  it('does not count a different operation after a failure', () => {
    const calls = attempts([{ status: 500, attrs: { 'url.full': 'http://dep/a' } }, { status: 200, attrs: { 'url.full': 'http://dep/b' } }]);
    expect(calls.map((c) => c.retries)).toEqual([0, 0]);
  });

  it('reads attempts inside a wrapping client span as one call', () => {
    const r = load(repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 60 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, name: 'Dep/Get', at: 5, for: 50, attrs: { 'server.address': 'dep' } },
      { id: 3, parent: 2, service: 'api', kind: CLIENT, at: 6, for: 10, error: true, attrs: http('dep', 503) },
      { id: 4, parent: 2, service: 'api', kind: CLIENT, at: 26, for: 10, attrs: http('dep', 200) },
    ]));
    expect(r.topology.services.api!.calls).toMatchObject([{ to: 'dep', retries: 1, backoff: 10 }]);
  });

  it('takes client retries from resend_count when each attempt is its own trace', () => {
    const r = load(repeat(40, (i) => [
      { id: 1, service: 'web', kind: CLIENT, at: 0, for: 20, ...(i % 4 === 3 ? { attrs: { 'http.request.resend_count': 1 } } : {}) },
      { id: 2, parent: 1, service: 'api', at: 2, for: 15 },
    ]));
    expect(Object.keys(r.topology.services)).toEqual(['api']);
    expect(r.topology.client.call).toMatchObject({ to: 'api', retries: 1 });
    expect(r.stats.requests).toBe(30);
  });
});

describe('timeouts and failures', () => {
  it('ties a call with no server span to the service its address reached before', () => {
    const r = load(repeat(40, (i) => [
      { id: 1, service: 'api', at: 0, for: i ? 30 : 900 },
      i
        ? { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 5, for: 20, attrs: http('10.0.0.7', 200) }
        : { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 5, for: 800, error: true, attrs: { 'server.address': '10.0.0.7', 'error.type': 'timeout' } },
      ...(i ? [{ id: 3, parent: 2, service: 'users', at: 7, for: 15 }] : []),
    ]));
    expect(Object.keys(r.topology.services)).toEqual(['api', 'users']);
    expect(r.topology.services.api!.calls[0]!.timeout).toBe(800);
    const f = field(r, 'services.api.calls.0.timeout')!;
    expect(f.source).toBe('assumed');
    expect(f.note).toContain('1 attempt ended in a timeout error after about 800ms');
  });

  it('blames a passed-on error on the service that caused it', () => {
    const r = load(repeat(40, (i) => [
      { id: 1, service: 'api', at: 0, for: 30, error: i < 10 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 5, for: 20, error: i < 10 },
      { id: 3, parent: 2, service: 'users', at: 7, for: 15, error: i < 10 },
    ]));
    expect(r.topology.services.api!.errorRate).toBe(0);
    expect(r.topology.services.users!.errorRate).toBe(0.25);
  });

  it('treats a 404 as a normal answer', () => {
    const r = load(repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 30 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 5, for: 20, error: true, attrs: http('dep', 404) },
    ]));
    expect(r.topology.services.dep!.errorRate).toBe(0);
    expect(r.topology.services.api!.calls[0]!.optional).toBe(false);
  });

  it('marks a call optional when requests survive its failure', () => {
    const r = load(repeat(40, (i) => [
      { id: 1, service: 'api', at: 0, for: 30 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 5, for: 20, error: i < 5, attrs: http('ads', i < 5 ? 500 : 200) },
    ]));
    expect(r.topology.services.api!.calls[0]!.optional).toBe(true);
    expect(field(r, 'services.api.calls.0.optional')!.source).toBe('inferred');
  });
});

describe('call shapes', () => {
  const calls = (n: number, gap: number, length = 10) =>
    Array.from({ length: n }, (_, i) => ({ id: 10 + i, parent: 1, service: 'api', kind: CLIENT, name: 'SELECT', at: 1 + i * gap, for: length, attrs: DB }));

  it('keeps the call rate for sequential, concurrent and occasional calls', () => {
    for (const [shape, expected] of [
      [(i: number) => calls(i % 2 ? 3 : 1, 12), 2],
      [(i: number) => calls(i % 2 ? 4 : 3, 0), 3.5],
      [(i: number) => calls(i % 4 ? 0 : 1, 0), 0.25],
      [() => calls(12, 11), 12],
    ] as const) {
      const r = load(repeat(40, (i) => [{ id: 1, service: 'api', at: 0, for: 200 }, ...shape(i)]));
      const rate = r.topology.services.api!.calls.reduce((a, c) => a + c.fanout * c.probability, 0);
      expect(rate).toBeCloseTo(expected, 2);
    }
  });

  it('keeps a few sequential calls as separate steps and folds long runs with a warning', () => {
    const few = load(repeat(40, () => [{ id: 1, service: 'api', at: 0, for: 60 }, ...calls(3, 15)]));
    expect(few.topology.services.api!.calls.map((c) => c.fanout)).toEqual([1, 1, 1]);
    const many = load(repeat(40, () => [{ id: 1, service: 'api', at: 0, for: 200 }, ...calls(12, 11)]));
    expect(many.topology.services.api!.calls).toMatchObject([{ fanout: 12 }]);
    expect(notes(many)).toContain('understates latency');
  });

  it('detects parallel calls to different services and subtracts overlap once', () => {
    const r = load(repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 40 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 10, for: 20, attrs: http('a', 200) },
      { id: 3, parent: 1, service: 'api', kind: CLIENT, at: 10, for: 15, attrs: http('b', 200) },
    ]));
    expect(r.topology.services.api).toMatchObject({ mode: 'parallel', latency: 20, variability: 0 });
  });

  it('does not count work after the response as latency', () => {
    const r = load(repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 20 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 15, for: 50, attrs: DB },
    ]));
    expect(r.topology.services.api!.latency).toBe(15);
  });

  it('breaks call cycles and says so', () => {
    const r = load(repeat(40, () => [
      { id: 1, service: 'a', at: 0, for: 50 },
      { id: 2, parent: 1, service: 'a', kind: CLIENT, at: 5, for: 40 },
      { id: 3, parent: 2, service: 'b', at: 6, for: 38 },
      { id: 4, parent: 3, service: 'b', kind: CLIENT, at: 10, for: 20 },
      { id: 5, parent: 4, service: 'a', at: 11, for: 18 },
    ]));
    expect(r.topology.services.a!.calls.map((c) => c.to)).toEqual(['b']);
    expect(r.topology.services.b!.calls).toEqual([]);
    expect(r.topology.services.b!.latency).toBe(38);
    expect(r.topology.client.rps).toBeCloseTo(10, 0);
    expect(notes(r)).toContain('b calls back into a');
  });
});

describe('traffic and entry points', () => {
  const spans = [
    ...repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 30 },
      { id: 2, parent: 1, service: 'api', kind: PRODUCER, name: 'orders publish', at: 5, for: 4, attrs: { 'messaging.system': 'kafka' } },
      { id: 3, parent: 2, service: 'worker', kind: CONSUMER, name: 'orders process', at: 50, for: 25 },
    ]),
    { trace: 900, id: 1, service: 'cron', kind: 1, at: 0, for: 30 },
  ];

  it('keeps queue consumers out of the synchronous graph', () => {
    const r = load(spans, { entry: 'api' });
    expect(Object.keys(r.topology.services)).toEqual(['api']);
    expect(r.topology.services.api!.latency).toBe(30);
    expect(notes(r)).toContain('api -> kafka');
    expect(notes(r)).toMatch(/Other entry points: worker \(40\), cron \(1\)/);
  });

  it('does not treat a consumer below an HTTP client span as the callee', () => {
    const r = load(repeat(40, () => [
      { id: 1, service: 'api', at: 0, for: 30 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, at: 5, for: 4, attrs: http('sqs.example.com', 200) },
      { id: 3, parent: 2, service: 'worker', kind: CONSUMER, at: 50, for: 25 },
    ]), { entry: 'api' });
    expect(Object.keys(r.topology.services)).toEqual(['api', 'sqs.example.com']);
  });

  it('can import from another entry point and rejects unknown ones', () => {
    expect(Object.keys(load(spans, { entry: 'worker' }).topology.services)).toEqual(['worker']);
    expect(() => load(spans, { entry: 'nope' })).toThrow(/Services: api, cron, worker/);
  });

  it('uses the callers of a service in the middle of the graph as its client', () => {
    const r = load(repeat(40, (i) => [
      { id: 1, service: 'edge', at: 0, for: 60 },
      ...(i % 4 ? [] : [{ id: 2, parent: 1, service: 'edge', kind: CLIENT, at: 1, for: 10, error: true, attrs: http('api', 503) }]),
      { id: 3, parent: 1, service: 'edge', kind: CLIENT, at: 21, for: 30, attrs: http('api', 200) },
      { id: 4, parent: 3, service: 'api', at: 22, for: 28 },
    ]), { entry: 'api' });
    expect(Object.keys(r.topology.services)).toEqual(['api']);
    expect(r.topology.client.call).toMatchObject({ to: 'api', retries: 1, backoff: 10 });
    expect(r.topology.client.rps).toBeCloseTo(10, 0);
  });

  it('corrects the rate for sampling and warns when it is unknown', () => {
    const plain = repeat(40, () => [{ id: 1, service: 'api', at: 0, for: 5 }]);
    expect(load(plain).topology.client.rps).toBeCloseTo(10, 1);
    expect(notes(load(plain))).toContain('--sampling');
    expect(load(plain, { sampling: 0.1 }).topology.client.rps).toBeCloseTo(100, 1);
    const marked = load(plain.map((s) => ({ ...s, traceState: 'ot=th:c' })));
    expect(marked.topology.client.rps).toBeCloseTo(40, 1);
    expect(notes(marked)).not.toContain('--sampling');
    const set = load(plain, { rps: 7 });
    expect(set.topology.client.rps).toBe(7);
    expect(field(set, 'client.rps')!.source).toBe('assumed');
  });

  it('does not invent a rate from one request', () => {
    const r = load([{ trace: 1, id: 1, service: 'api', at: 0, for: 5 }]);
    expect(field(r, 'client.rps')!.source).toBe('assumed');
    expect(notes(r)).toContain('too little to measure a rate');
  });

  it('shortens the run for heavy traffic and refuses what cannot be simulated', () => {
    const plain = repeat(40, () => [{ id: 1, service: 'api', at: 0, for: 5 }]);
    expect(load(plain, { rps: 10_000 }).topology.simulation.duration).toBe(15_000);
    expect(() => load(plain, { rps: 90_000 })).toThrow(/lower --rps/);
  });

  it('reports incomplete traces', () => {
    const r = load([
      ...repeat(40, () => [{ id: 1, parent: 99, service: 'api', at: 0, for: 20 }]),
      { trace: 800, id: 5, parent: 98, service: 'api', kind: CLIENT, at: 3, for: 5, attrs: DB },
      { trace: 1, id: 6, parent: 1, service: 'api', kind: CLIENT, name: 'mystery', at: 3, for: 5 },
    ]);
    expect(notes(r)).toContain('Counted 40 requests as outside traffic');
    expect(notes(r)).toContain('1 partial request with a missing parent span');
    expect(notes(r)).toContain('api: mystery');
    expect(r.topology.services.api!.calls).toEqual([]);
  });
});

describe('hostile and awkward input', () => {
  it('turns any service name into a valid one', () => {
    for (const service of ['client', 'constructor', 'Order Service', '../etc', '日本', 'x'.repeat(200), '__proto__']) {
      const r = load(repeat(3, () => [{ id: 1, service, at: 0, for: 5 }]));
      expect(Object.keys(r.topology.services)).toHaveLength(1);
      expect(parseTopology(renderImport(r))).toEqual(r.topology);
    }
  });

  it('keeps span text inside comments', () => {
    const r = load(repeat(3, () => [
      { id: 1, service: 'api', at: 0, for: 5 },
      { id: 2, parent: 1, service: 'api', kind: CLIENT, name: 'x\nservices: {}\r\u001b[31m', at: 1, for: 1 },
    ]));
    const yaml = renderImport(r);
    expect(yaml).not.toMatch(/^services: \{\}/m);
    expect(yaml).not.toContain('\u001b');
    expect(Object.keys(parseTopology(yaml).services)).toEqual(['api']);
  });

  it('handles very deep traces and parent loops', () => {
    const deep = Array.from({ length: 20_000 }, (_, i) => ({ trace: 1, id: i + 1, ...(i ? { parent: i } : {}), service: 'api', kind: i ? 1 : SERVER, at: 0, for: 5 }));
    expect(load(deep).stats.spans).toBe(20_000);
    const loop = [{ trace: 2, id: 1, parent: 2, service: 'b', at: 0, for: 1 }, { trace: 2, id: 2, parent: 1, service: 'b', at: 0, for: 1 }];
    expect(Object.keys(load([...deep.slice(0, 3), ...loop]).topology.services)).toEqual(['api']);
    expect(() => load(loop)).toThrow(ImportError);
  });
});

describe('loadwake import', () => {
  const streams = () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
    return { out, err };
  };
  afterEach(() => vi.restoreAllMocks());

  it('prints only the topology on stdout, so it can be piped', () => {
    const { out, err } = streams();
    expect(main(['import', FIXTURE])).toBe(0);
    expect(Object.keys(parseTopology(out.join('')).services)).toHaveLength(6);
    expect(err.join('')).toMatch(/imported \d+ spans from 40 traces: 6 services/);
  });

  it('writes a file that the other commands accept', () => {
    streams();
    const file = join(mkdtempSync(join(tmpdir(), 'loadwake-')), 'topology.yaml');
    expect(main(['import', FIXTURE, '--out', file, '--seed', '9'])).toBe(0);
    expect(parseTopology(readFileSync(file, 'utf8')).simulation.seed).toBe(9);
    expect(main(['check', file])).toBe(0);
    expect(main(['simulate', file])).toBe(0);
  });

  it('lists the source of each value with --json', () => {
    const { out } = streams();
    expect(main(['import', FIXTURE, '--json'])).toBe(0);
    const r = JSON.parse(out.join('')) as ImportResult;
    expect(new Set(r.fields.map((f) => f.source))).toEqual(new Set(['measured', 'inferred', 'assumed']));
  });

  it('exits 2 on bad input or options', () => {
    streams();
    const bad = join(mkdtempSync(join(tmpdir(), 'loadwake-')), 'bad.json');
    writeFileSync(bad, '{"data":[]}');
    for (const argv of [['import'], ['import', bad], ['import', FIXTURE, '--entry', 'nope'], ['import', FIXTURE, '--sampling', '0'], ['import', FIXTURE, '--sampling', '0.5', '--rps', '5'], ['check', 'examples/checkout.yaml', '--entry', 'api']]) {
      expect(main(argv)).toBe(2);
    }
  });
});
