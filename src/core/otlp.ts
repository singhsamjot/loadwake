/** Reader for OTLP JSON trace exports: a single document or JSON Lines. */

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

export const KIND = { unspecified: 0, internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;

export type AttrValue = string | number | boolean;

export interface Span {
  traceId: string;
  spanId: string;
  parentId: string | null;
  service: string;
  name: string;
  kind: number;
  /** Milliseconds since the first span in the export. */
  start: number;
  end: number;
  /** Span status is ERROR. */
  error: boolean;
  message: string;
  attrs: Record<string, AttrValue>;
  /** Traces this span stands for, from the sampling threshold in tracestate, or null when unknown. */
  adjustedCount: number | null;
}

export interface SpanSet {
  spans: Span[];
  traces: number;
  duplicates: number;
  /** Spans without valid IDs or timestamps. */
  malformed: number;
  /** The last line was cut off, as happens when copying a file that is still being written. */
  truncated: boolean;
}

export const IMPORT_LIMITS = {
  inputBytes: 256 * 1024 * 1024,
  spans: 1_000_000,
};

/** Attributes the importer reads. The rest are dropped to keep large exports in memory. */
const KEEP = new Set([
  'server.service.name', 'service.peer.name', 'peer.service',
  'server.address', 'server.port', 'net.peer.name', 'net.peer.port', 'url.full', 'http.url',
  'db.system.name', 'db.system', 'db.namespace', 'db.name', 'messaging.system', 'gen_ai.provider.name', 'rpc.service',
  'http.response.status_code', 'http.status_code', 'http.request.resend_count', 'http.resend_count',
  'http.request.method', 'http.method', 'error.type', 'rpc.response.status_code', 'rpc.grpc.status_code',
]);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);

function scalar(v: unknown): AttrValue | undefined {
  if (!isObj(v)) return undefined;
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.boolValue === 'boolean') return v.boolValue;
  // 64-bit integers are strings in OTLP JSON, and receivers must accept numbers too.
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

const HEX_TRACE = /^[0-9a-f]{32}$/i;
const HEX_SPAN = /^[0-9a-f]{16}$/i;
const ZERO = /^0*$/;

function nanos(v: unknown): bigint | null {
  if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return BigInt(v);
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
  return null;
}

const KIND_NAMES: Record<string, number> = {
  SPAN_KIND_INTERNAL: 1, SPAN_KIND_SERVER: 2, SPAN_KIND_CLIENT: 3, SPAN_KIND_PRODUCER: 4, SPAN_KIND_CONSUMER: 5,
};

// OTLP requires integer enums, but generic protobuf JSON dumps write the names.
const kindOf = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' ? (KIND_NAMES[v] ?? 0) : 0);

/** Adjusted count from the consistent-sampling threshold, `ot=th:<hex>`, in a W3C tracestate. */
export function adjustedCount(traceState: unknown): number | null {
  if (typeof traceState !== 'string') return null;
  const ot = traceState.split(',').map((m) => m.trim()).find((m) => m.startsWith('ot='));
  const th = ot?.slice(3).split(';').find((kv) => kv.startsWith('th:'))?.slice(3);
  if (!th || !/^[0-9a-f]{1,14}$/.test(th)) return null;
  const max = 2 ** 56;
  return max / (max - Number(BigInt(`0x${th.padEnd(14, '0')}`)));
}

function describeForeign(doc: unknown): string | null {
  const first = Array.isArray(doc) ? doc[0] : isObj(doc) && Array.isArray(doc.data) ? doc.data[0] : null;
  if (Array.isArray(doc) && isObj(first) && ('localEndpoint' in first || 'traceId' in first)) return 'Zipkin JSON';
  if (isObj(first) && 'spans' in first && 'processes' in first) return 'Jaeger JSON';
  if (isObj(doc) && ('batches' in doc || 'trace' in doc)) return 'a Grafana Tempo API response';
  return null;
}

/** Decode one OTLP JSON document or a JSON Lines export. Shared by traces and metrics. */
export function decodeOtlp(text: string): { docs: unknown[]; truncated: boolean } {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return { docs: [JSON.parse(body)], truncated: false };
  } catch (whole) {
    const lines = body.split('\n').map((l) => l.trim());
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    const docs: unknown[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      try {
        docs.push(JSON.parse(lines[i]!));
      } catch (e) {
        if (!docs.length) throw new ImportError(`input is not JSON or JSON Lines: ${(whole as Error).message}`);
        if (i === lines.length - 1) return { docs, truncated: true };
        throw new ImportError(`line ${i + 1} is not valid JSON: ${(e as Error).message}`);
      }
    }
    return { docs, truncated: false };
  }
}

export function parseOtlp(text: string): SpanSet {
  if (!text.trim()) throw new ImportError('input is empty');
  const { docs, truncated } = decodeOtlp(text);

  const spans: Span[] = [];
  const namespaces: string[] = [];
  const seen = new Map<string, Set<string>>();
  let duplicates = 0;
  let malformed = 0;
  let origin: bigint | null = null;
  let sawTraces = false;

  for (const doc of docs) {
    if (!isObj(doc) || !Array.isArray(doc.resourceSpans)) continue;
    sawTraces = true;
    for (const rs of list(doc.resourceSpans)) {
      const resource = isObj(rs.resource) ? rs.resource.attributes : undefined;
      const service = attribute(resource, 'service.name') ?? 'unknown_service';
      const namespace = attribute(resource, 'service.namespace') ?? '';
      for (const ss of list(rs.scopeSpans)) {
        for (const s of list(ss.spans)) {
          const start = nanos(s.startTimeUnixNano);
          const end = nanos(s.endTimeUnixNano);
          const { traceId, spanId } = s;
          if (
            typeof traceId !== 'string' || !HEX_TRACE.test(traceId) || ZERO.test(traceId) ||
            typeof spanId !== 'string' || !HEX_SPAN.test(spanId) || ZERO.test(spanId) ||
            !start || !end || end < start
          ) {
            malformed++;
            continue;
          }
          const tid = traceId.toLowerCase();
          const sid = spanId.toLowerCase();
          let ids = seen.get(tid);
          if (!ids) seen.set(tid, (ids = new Set()));
          // Exporters resend a batch when an acknowledgement is lost.
          if (ids.has(sid)) {
            duplicates++;
            continue;
          }
          ids.add(sid);
          if (spans.length >= IMPORT_LIMITS.spans) throw new ImportError(`more than ${IMPORT_LIMITS.spans} spans; import a shorter time range`);
          origin ??= start;

          const attrs: Record<string, AttrValue> = {};
          for (const a of list(s.attributes)) {
            if (typeof a.key !== 'string' || !KEEP.has(a.key)) continue;
            const v = scalar(a.value);
            if (v !== undefined && v !== '') attrs[a.key] = v;
          }
          const parent = typeof s.parentSpanId === 'string' && !ZERO.test(s.parentSpanId) ? s.parentSpanId.toLowerCase() : null;
          const status = isObj(s.status) ? s.status : {};
          spans.push({
            traceId: tid,
            spanId: sid,
            parentId: parent,
            service,
            name: typeof s.name === 'string' ? s.name : '',
            kind: kindOf(s.kind),
            start: Number(start - origin) / 1e6,
            end: Number(end - origin) / 1e6,
            error: status.code === 2 || status.code === 'STATUS_CODE_ERROR',
            message: typeof status.message === 'string' ? status.message : '',
            attrs,
            adjustedCount: adjustedCount(s.traceState),
          });
          namespaces.push(namespace);
        }
      }
    }
  }

  if (!sawTraces) {
    const foreign = describeForeign(docs[0]);
    throw new ImportError(
      foreign
        ? `this looks like ${foreign}. loadwake reads OTLP JSON, which the OpenTelemetry Collector file exporter writes`
        : 'no resourceSpans found. loadwake reads OTLP JSON traces, which the OpenTelemetry Collector file exporter writes',
    );
  }
  if (!spans.length) throw new ImportError(malformed ? `all ${malformed} spans have invalid IDs or timestamps` : 'the export contains no spans');

  // service.name is only unique within a namespace, so qualify names that repeat.
  const byName = new Map<string, Set<string>>();
  spans.forEach((s, i) => {
    let set = byName.get(s.service);
    if (!set) byName.set(s.service, (set = new Set()));
    set.add(namespaces[i]!);
  });
  spans.forEach((s, i) => {
    if (namespaces[i] && byName.get(s.service)!.size > 1) s.service = `${namespaces[i]}.${s.service}`;
  });

  return { spans, traces: seen.size, duplicates, malformed, truncated };
}
