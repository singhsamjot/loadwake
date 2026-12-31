# Importing OpenTelemetry metrics

`loadwake import` builds a first topology from an exported metrics file, or from traces. Traces remain the better source for the call graph, retries and fan-out. Metrics are useful when that is the export you have, and they can supply a limit that traces never record.

```bash
loadwake import metrics.json --out topology.yaml
loadwake check topology.yaml
```

The input is [OTLP JSON](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding), either one document or JSON Lines, as written by the Collector [file exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/fileexporter). The same options as [trace import](importing-traces.md) apply, except `--sampling`, which describes traces.

[`examples/metrics/checkout.json`](../examples/metrics/checkout.json) is a small illustrative document. It was written for this repository so the command has something to read. It is not a capture from production, and it does not record concurrency, queue size or timeouts.

## What is read

| Metric | Used for |
| --- | --- |
| `http.server.request.duration`, `http.server.duration` | Request count, server latency and error rate |
| `http.client.request.duration`, `http.client.duration` | Calls from this service to `server.address` or `peer.service` |
| `rpc.server.call.duration`, `rpc.server.duration` | The same, for RPC servers |
| `rpc.client.call.duration`, `rpc.client.duration` | Calls to an RPC peer |
| `db.client.operation.duration`, `db.client.duration` | Calls to a database named by its address or `db.system.name` |
| `jvm.executor.thread.limit` | `concurrency`, when the service records exactly one executor |
| `jvm.executor.queue.capacity` | `queue`, when the service records exactly one executor |
| `db.client.connection.limit`, `db.client.connection.max` | `concurrency` of the database the pool names. Marked inferred: this is the caller's pool limit, not a count of the database's workers |

Stable duration metrics use seconds. The older names use milliseconds. A unit on the metric wins when it is one loadwake knows.

Cumulative histograms use the latest point. Delta histograms add their points. The request rate is the entry service's request count divided by the time from `startTimeUnixNano` to `timeUnixNano`.

Local latency is the server mean minus the downstream calls that service recorded, assuming those calls ran one after another. When a dependency sent no server metric, its latency is the mean seen by callers.

Calls per request become `fanout` and `probability` so the call rate matches. That choice is inferred: metrics cannot tell fan-out, repeated calls and retries apart.

## What stays assumed

| Field | When it stays `ASSUMED` |
| --- | --- |
| `concurrency` | No limit metric above is present. `http.server.active_requests`, `jvm.executor.thread.count` and `db.client.connection.count` are occupancy, not the limit. |
| `queue` | No `jvm.executor.queue.capacity`. The current queue size, pending requests and active requests are not the queue limit. |
| `timeout` | Always, for a metrics import. A timeout error or `db.client.connection.timeouts` counts failures. It does not record the configured timeout. |
| `retries`, `retryBudget`, `breaker`, `jitter`, `dropExpired` | Metrics do not show them. They stay at the loadwake defaults. |

If a service records `jvm.executor.thread.limit` for more than one executor, concurrency stays `ASSUMED`. Adding those limits together would invent a worker count the export does not state.

Several callers may each record a pool limit for the same database. The import adds those limits and marks the result inferred.

## Traces and metrics together

If one export contains both `resourceSpans` and `resourceMetrics`, traces build the topology. Metrics then replace concurrency or queue only when they record the limit. Latencies measured from spans are left unchanged.

## What metrics cannot see

- Retries, unless you set them. A higher client call count than server request count may be fan-out, repeats or retries.
- Which executor serves requests, when a process exports several.
- A production limit that was never exported. Replace every value marked `ASSUMED` before you trust a verdict.
