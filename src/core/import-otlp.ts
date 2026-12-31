import { decodeOtlp, ImportError, parseOtlp } from './otlp.js';
import { hasResourceMetrics, hasResourceSpans, parseOtlpMetrics } from './otlp-metrics.js';
import { inferTopology, type ImportOptions, type ImportResult } from './import.js';
import { importMetrics, overlayMetricLimits } from './import-metrics.js';

/**
 * Import an OTLP JSON export of traces, metrics, or both.
 * Traces build the call graph. Metrics fill a limit only when they record it.
 * A metrics-only export builds the graph from client and server duration metrics.
 */
export function importTelemetry(input: string, opts: ImportOptions = {}): ImportResult {
  if (!input.trim()) throw new ImportError('input is empty');
  const { docs } = decodeOtlp(input);
  const traces = docs.some(hasResourceSpans);
  const metrics = docs.some(hasResourceMetrics);
  if (traces) {
    const result = inferTopology(parseOtlp(input), opts);
    if (!metrics) return result;
    const set = parseOtlpMetrics(input);
    return overlayMetricLimits(result, set.points);
  }
  if (metrics) return importMetrics(input, opts);
  // Keep the trace importer's error for Jaeger, Zipkin, Tempo and empty input.
  return inferTopology(parseOtlp(input), opts);
}
