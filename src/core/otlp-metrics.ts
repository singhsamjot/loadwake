/** Reader for OTLP JSON metric exports: a single document or JSON Lines. */

import { decodeOtlp, ImportError, IMPORT_LIMITS, type AttrValue } from './otlp.js';

export type MetricKind = 'gauge' | 'sum' | 'histogram' | 'exponentialHistogram' | 'summary';

export interface MetricPoint {
  service: string;
  namespace: string;
  name: string;
  unit: string;
  kind: MetricKind;
  /** 1 delta, 2 cumulative, 0 unspecified. Gauges have no temporality. */
  temporality: number;
  attrs: Record<string, AttrValue>;
  startNs: bigint | null;
  timeNs: bigint;
  value: number | null;
  count: number | null;
  sum: number | null;
  bounds: number[];
  buckets: number[];
}

export interface MetricSet {
  points: MetricPoint[];
  malformed: number;
  truncated: boolean;
  /** True when at least one document carried resourceMetrics. */
  present: boolean;
}

export const METRIC_LIMITS = {
  points: 1_000_000,
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);

function scalar(v: unknown): AttrValue | undefined {
  if (!isObj(v)) return undefined;
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.boolValue === 'boolean') return v.boolValue;
  const n = v.intValue ?? v.doubleValue;
  if (typeof n === 'number' || typeof n === 'string') {
    const x = Number(n);
    if (n !== '' && Number.isFinite(x)) return x;
  }
  return undefined;
}

function attribute(attrs: unknown, key: string): string | undefined {
  const found = list(attrs).find((a) => a.key === key);
  const v = found && scalar(found.value);
  return v === undefined || v === '' ? undefined : String(v);
}

function attributes(attrs: unknown): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  for (const a of list(attrs)) {
    if (typeof a.key !== 'string') continue;
    const v = scalar(a.value);
    if (v !== undefined && v !== '') out[a.key] = v;
  }
  return out;
}

function nanos(v: unknown): bigint | null {
  if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return BigInt(v);
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
  return null;
}

function finite(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function numbers(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => finite(x)).filter((x): x is number => x !== null);
}

const TEMPORALITY: Record<string, number> = {
  AGGREGATION_TEMPORALITY_DELTA: 1,
  AGGREGATION_TEMPORALITY_CUMULATIVE: 2,
};

function temporality(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') return TEMPORALITY[v] ?? 0;
  return 0;
}

function kindOf(metric: Obj): { kind: MetricKind; body: Obj } | null {
  for (const kind of ['gauge', 'sum', 'histogram', 'exponentialHistogram', 'summary'] as const) {
    if (isObj(metric[kind])) return { kind, body: metric[kind] };
  }
  return null;
}

/** True when a decoded document is an OTLP metrics export, including an empty one. */
export function hasResourceMetrics(doc: unknown): boolean {
  return isObj(doc) && Array.isArray(doc.resourceMetrics);
}

/** True when a decoded document is an OTLP trace export. */
export function hasResourceSpans(doc: unknown): boolean {
  return isObj(doc) && Array.isArray(doc.resourceSpans);
}

export function parseOtlpMetrics(text: string): MetricSet {
  if (!text.trim()) throw new ImportError('input is empty');
  if (text.length > IMPORT_LIMITS.inputBytes) throw new ImportError(`input exceeds ${IMPORT_LIMITS.inputBytes} bytes`);
  const { docs, truncated } = decodeOtlp(text);
  const points: MetricPoint[] = [];
  let malformed = 0;
  let present = false;

  for (const doc of docs) {
    if (!hasResourceMetrics(doc)) continue;
    present = true;
    for (const rm of list((doc as Obj).resourceMetrics)) {
      const resource = isObj(rm.resource) ? rm.resource.attributes : undefined;
      const service = attribute(resource, 'service.name') ?? 'unknown_service';
      const namespace = attribute(resource, 'service.namespace') ?? '';
      for (const sm of list(rm.scopeMetrics)) {
        for (const metric of list(sm.metrics)) {
          const found = kindOf(metric);
          const name = typeof metric.name === 'string' ? metric.name : '';
          if (!found || !name) {
            malformed++;
            continue;
          }
          const unit = typeof metric.unit === 'string' ? metric.unit : '';
          const tempo = found.kind === 'gauge' ? 0 : temporality(found.body.aggregationTemporality);
          for (const p of list(found.body.dataPoints)) {
            const time = nanos(p.timeUnixNano);
            if (!time) {
              malformed++;
              continue;
            }
            if (points.length >= METRIC_LIMITS.points) throw new ImportError(`more than ${METRIC_LIMITS.points} metric points; import a shorter time range`);
            const start = nanos(p.startTimeUnixNano);
            const value = finite(p.asDouble) ?? finite(p.asInt);
            const count = finite(p.count);
            const sum = finite(p.sum);
            points.push({
              service,
              namespace,
              name,
              unit,
              kind: found.kind,
              temporality: tempo,
              attrs: attributes(p.attributes),
              startNs: start,
              timeNs: time,
              value,
              count,
              sum,
              bounds: numbers(p.explicitBounds),
              buckets: numbers(p.bucketCounts),
            });
          }
        }
      }
    }
  }

  return { points, malformed, truncated, present };
}

/** Qualify a service name that appears in more than one namespace, matching the trace importer. */
export function qualifyServices(points: MetricPoint[]): void {
  const byName = new Map<string, Set<string>>();
  for (const p of points) {
    let set = byName.get(p.service);
    if (!set) byName.set(p.service, (set = new Set()));
    set.add(p.namespace);
  }
  for (const p of points) {
    if (p.namespace && byName.get(p.service)!.size > 1) p.service = `${p.namespace}.${p.service}`;
  }
}
