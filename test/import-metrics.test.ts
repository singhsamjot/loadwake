import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { importTraces, renderImport, type ImportResult } from '../src/core/import.js';
import { importMetrics } from '../src/core/import-metrics.js';
import { importTelemetry } from '../src/core/import-otlp.js';
import { parseOtlpMetrics } from '../src/core/otlp-metrics.js';
import { parseTopology } from '../src/core/parse.js';
import { simulate } from '../src/index.js';

const T0 = 1_798_600_000_000_000_000n;
const time = (ms: number) => String(T0 + BigInt(Math.round(ms * 1e6)));

type Attrs = Record<string, string | number>;

interface Hist {
  service: string;
  name: string;
  unit?: string;
  count: number;
  /** Mean duration in the metric unit. */
  mean: number;
  attrs?: Attrs;
  startMs?: number;
  endMs?: number;
  temporality?: number;
}

interface Gauge {
  service: string;
  name: string;
  value: number;
  attrs?: Attrs;
  endMs?: number;
}

const attrs = (a: Attrs = {}) => Object.entries(a).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } }));

function metricsDoc(parts: { histograms?: Hist[]; gauges?: Gauge[] }) {
  const byService = new Map<string, object[]>();
  const add = (service: string, metric: object) => {
    const list = byService.get(service) ?? [];
    list.push(metric);
    byService.set(service, list);
  };
  for (const h of parts.histograms ?? []) {
    add(h.service, {
      name: h.name,
      unit: h.unit ?? 's',
      histogram: {
        aggregationTemporality: h.temporality ?? 2,
        dataPoints: [{
          attributes: attrs(h.attrs),
          startTimeUnixNano: time(h.startMs ?? 0),
          timeUnixNano: time(h.endMs ?? 10_000),
          count: String(h.count),
          sum: h.mean * h.count,
        }],
      },
    });
  }
  for (const g of parts.gauges ?? []) {
    add(g.service, {
      name: g.name,
      unit: '1',
      sum: {
        aggregationTemporality: 2,
        isMonotonic: false,
        dataPoints: [{
          attributes: attrs(g.attrs),
          startTimeUnixNano: time(0),
          timeUnixNano: time(g.endMs ?? 10_000),
          asInt: String(g.value),
        }],
      },
    });
  }
  return {
    resourceMetrics: [...byService].map(([service, metrics]) => ({
      resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
      scopeMetrics: [{ metrics }],
    })),
  };
}

const field = (r: ImportResult, path: string) => r.fields.find((f) => f.path.join('.') === path);
const load = (parts: { histograms?: Hist[]; gauges?: Gauge[] }, opts = {}) => importMetrics(JSON.stringify(metricsDoc(parts)), opts);

/** api calls payments. Neither service records a concurrency, queue or timeout limit. */
const checkout: { histograms: Hist[] } = {
  histograms: [
    { service: 'api', name: 'http.server.request.duration', count: 40, mean: 0.05, attrs: { 'http.response.status_code': 200 } },
    { service: 'api', name: 'http.client.request.duration', count: 40, mean: 0.03, attrs: { 'server.address': 'payments', 'http.response.status_code': 200 } },
    { service: 'payments', name: 'http.server.request.duration', count: 40, mean: 0.028, attrs: { 'http.response.status_code': 200 } },
    { service: 'payments', name: 'http.server.request.duration', count: 4, mean: 0.04, attrs: { 'http.response.status_code': 500, 'error.type': '500' } },
  ],
};

describe('reading OTLP metrics', () => {
  it('reads histogram counts written as strings and JSON Lines', () => {
    const doc = metricsDoc(checkout);
    const set = parseOtlpMetrics(`${JSON.stringify(doc)}\n`);
    expect(set.present).toBe(true);
    expect(set.points.length).toBe(4);
    expect(set.points[0]!.count).toBe(40);
  });

  it('rejects a metrics export with no duration metrics', () => {
    expect(() => load({ gauges: [{ service: 'api', name: 'http.server.active_requests', value: 3 }] })).toThrow(/duration metrics/);
  });
});

describe('importing metrics', () => {
  const r = load(checkout);

  it('builds the call graph, rate and latency from duration metrics', () => {
    expect(r.topology.client.call.to).toBe('api');
    expect(r.topology.services.api!.calls.map((c) => c.to)).toEqual(['payments']);
    expect(r.topology.client.rps).toBeCloseTo(4, 5);
    // api server mean is 50ms and the call to payments averages 30ms, so local time is about 20ms.
    expect(r.topology.services.api!.latency).toBeGreaterThan(15);
    expect(r.topology.services.api!.latency).toBeLessThan(25);
    expect(r.topology.services.payments!.errorRate).toBeCloseTo(4 / 44, 2);
    expect(field(r, 'services.api.latency')!.source).toBe('inferred');
    expect(field(r, 'client.rps')!.source).toBe('measured');
  });

  it('leaves concurrency, queue and timeout assumed when the export does not record those limits', () => {
    const yaml = renderImport(r);
    for (const line of yaml.split('\n')) if (/^\s+(concurrency|queue|timeout):/.test(line)) expect(line).toContain('# ASSUMED:');
    for (const f of r.fields) {
      if (['concurrency', 'queue', 'timeout'].includes(String(f.path.at(-1)))) expect(f.source).toBe('assumed');
    }
    expect(field(r, 'client.call.timeout')!.note).toContain('do not record the client timeout');
  });

  it('does not treat occupancy as a concurrency or queue limit', () => {
    const busy = load({
      ...checkout,
      gauges: [
        { service: 'api', name: 'http.server.active_requests', value: 17 },
        { service: 'api', name: 'jvm.executor.queue.size', value: 40, attrs: { 'jvm.executor.name': 'http' } },
        { service: 'api', name: 'jvm.executor.thread.count', value: 12, attrs: { 'jvm.executor.name': 'http' } },
        { service: 'payments', name: 'db.client.connection.pending_requests', value: 9, attrs: { 'server.address': 'db' } },
      ],
    });
    expect(field(busy, 'services.api.concurrency')!.source).toBe('assumed');
    expect(field(busy, 'services.api.queue')!.source).toBe('assumed');
    expect(busy.topology.services.api!.concurrency).not.toBe(17);
    expect(busy.topology.services.api!.queue).not.toBe(40);
    expect(busy.warnings.join('\n')).toContain('occupancy');
  });

  it('uses a recorded executor limit and queue capacity', () => {
    const limited = load({
      ...checkout,
      gauges: [
        { service: 'payments', name: 'jvm.executor.thread.limit', value: 8, attrs: { 'jvm.executor.name': 'http' } },
        { service: 'payments', name: 'jvm.executor.queue.capacity', value: 32, attrs: { 'jvm.executor.name': 'http' } },
        { service: 'payments', name: 'jvm.executor.thread.count', value: 3, attrs: { 'jvm.executor.name': 'http' } },
      ],
    });
    expect(limited.topology.services.payments!.concurrency).toBe(8);
    expect(limited.topology.services.payments!.queue).toBe(32);
    expect(field(limited, 'services.payments.concurrency')!.source).toBe('measured');
    expect(field(limited, 'services.payments.queue')!.source).toBe('measured');
    expect(field(limited, 'services.api.concurrency')!.source).toBe('assumed');
    expect(field(limited, 'services.payments.calls.0.timeout')?.source ?? field(limited, 'client.call.timeout')!.source).toBe('assumed');
    expect(field(limited, 'client.call.timeout')!.source).toBe('assumed');
  });

  it('leaves concurrency assumed when several executors record a limit', () => {
    const many = load({
      ...checkout,
      gauges: [
        { service: 'api', name: 'jvm.executor.thread.limit', value: 8, attrs: { 'jvm.executor.name': 'http' } },
        { service: 'api', name: 'jvm.executor.thread.limit', value: 2, attrs: { 'jvm.executor.name': 'admin' } },
      ],
    });
    expect(field(many, 'services.api.concurrency')!.source).toBe('assumed');
    expect(many.warnings.join('\n')).toContain('2 executors');
  });

  it('applies a caller pool limit to the dependency and still assumes the queue and timeout', () => {
    const pooled = load({
      histograms: [
        { service: 'orders', name: 'http.server.request.duration', count: 40, mean: 0.02 },
        { service: 'orders', name: 'db.client.operation.duration', count: 40, mean: 0.008, attrs: { 'server.address': 'orders-db', 'db.system.name': 'postgresql', 'db.namespace': 'orders' } },
      ],
      gauges: [
        { service: 'orders', name: 'db.client.connection.limit', value: 10, attrs: { 'db.client.connection.pool.name': 'orders-db', 'server.address': 'orders-db' } },
      ],
    });
    expect(pooled.topology.services.orders!.calls[0]!.to).toBe('orders-db');
    expect(pooled.topology.services['orders-db']!.concurrency).toBe(10);
    expect(field(pooled, 'services.orders-db.concurrency')!.source).toBe('inferred');
    expect(field(pooled, 'services.orders-db.queue')!.source).toBe('assumed');
    expect(field(pooled, 'services.orders.calls.0.timeout')!.source).toBe('assumed');
    expect(field(pooled, 'services.orders.concurrency')!.source).toBe('assumed');
  });

  it('writes a topology that parses and simulates', () => {
    const t = parseTopology(renderImport(r));
    expect(t).toEqual(r.topology);
    expect(simulate(t).client.success).toBeGreaterThan(0.5);
  });

  it('does not invent a rate from a window shorter than a second', () => {
    const short = load({
      histograms: [{ service: 'api', name: 'http.server.request.duration', count: 4, mean: 0.01, startMs: 0, endMs: 200 }],
    });
    expect(field(short, 'client.rps')!.source).toBe('assumed');
  });
});

describe('traces stay the source of the call graph', () => {
  it('still imports the example trace export', () => {
    const traces = importTraces(readFileSync('examples/traces/checkout.jsonl', 'utf8'));
    const again = importTelemetry(readFileSync('examples/traces/checkout.jsonl', 'utf8'));
    expect(again.topology).toEqual(traces.topology);
    expect(again.stats.spans).toBe(traces.stats.spans);
  });

  it('fills a recorded limit from metrics without replacing span measurements', () => {
    const traces = readFileSync('examples/traces/checkout.jsonl', 'utf8');
    const base = importTraces(traces);
    const mixed = `${traces}\n${JSON.stringify(metricsDoc({
      histograms: [{ service: 'payments', name: 'http.server.request.duration', count: 10, mean: 0.5 }],
      gauges: [
        { service: 'payments', name: 'jvm.executor.thread.limit', value: 6, attrs: { 'jvm.executor.name': 'pay' } },
        { service: 'payments', name: 'http.server.active_requests', value: 99 },
      ],
    }))}\n`;
    const r = importTelemetry(mixed);
    expect(r.topology.services.payments!.latency).toBe(base.topology.services.payments!.latency);
    expect(r.topology.services.payments!.concurrency).toBe(6);
    expect(field(r, 'services.payments.concurrency')!.source).toBe('measured');
    expect(field(r, 'services.payments.queue')!.source).toBe('assumed');
    expect(field(r, 'services.api.concurrency')!.source).toBe('assumed');
    expect(r.topology.services.api!.calls.map((c) => c.to).sort()).toEqual(base.topology.services.api!.calls.map((c) => c.to).sort());
  });

  it('keeps concurrency assumed when mixed metrics record only occupancy', () => {
    const traces = readFileSync('examples/traces/checkout.jsonl', 'utf8');
    const mixed = `${traces}\n${JSON.stringify(metricsDoc({
      gauges: [{ service: 'api', name: 'http.server.active_requests', value: 25 }],
    }))}\n`;
    const r = importTelemetry(mixed);
    for (const f of r.fields) if (f.path.at(-1) === 'concurrency' || f.path.at(-1) === 'queue') expect(f.source).toBe('assumed');
  });
});

describe('loadwake import of metrics', () => {
  const streams = () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
    return { out, err };
  };
  afterEach(() => vi.restoreAllMocks());

  it('prints a topology for a metrics export', () => {
    const { out, err } = streams();
    const file = 'examples/metrics/checkout.json';
    expect(main(['import', file])).toBe(0);
    const t = parseTopology(out.join(''));
    expect(t.client.call.to).toBe('api');
    expect(err.join('')).toMatch(/metric point/);
    expect(out.join('')).toContain('# ASSUMED:');
  });
});
