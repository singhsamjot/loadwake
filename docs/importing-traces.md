# Importing OpenTelemetry traces

`loadwake import` builds a first topology from exported traces, so you can start from observed calls and latencies and fill in the limits yourself. The same command also reads [metrics](importing-metrics.md).

```bash
loadwake import traces.jsonl --out topology.yaml
loadwake check topology.yaml
```

The topology goes to stdout or `--out`. A summary goes to stderr, so the output can be piped:

```bash
loadwake import traces.jsonl | loadwake check -
```

| Option | Purpose |
| --- | --- |
| `--entry <service>` | Service that receives client traffic. Defaults to the one with the most requests from outside. |
| `--sampling <ratio>` | Share of traces kept by sampling. `0.1` multiplies the observed rate by ten. |
| `--rps <n>` | Set the client rate yourself. |
| `--json` | Emit the topology with the source of every value. |

## Getting an export

The input is [OTLP JSON](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding), either one document or [JSON Lines](https://opentelemetry.io/docs/specs/otel/protocol/file-exporter/). The Collector's [file exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/fileexporter) writes it. Leave `format` at `json` and do not set `compression`:

```yaml
exporters:
  file:
    path: /data/traces.jsonl
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [file]
```

To combine rotated files, run `cat traces-*.jsonl | loadwake import -`. A gap between files counts as quiet time and lowers the rate, so pass `--rps` if there is one.

Capture normal traffic. Latency measured during an incident includes queueing, and loadwake would then add its own queueing on top. A few hundred requests give steadier numbers than a few dozen.

Jaeger, Zipkin and Tempo API responses are not OTLP and are rejected. An export can be up to 256 MiB and one million spans.

[`examples/traces/checkout.jsonl`](../examples/traces/checkout.jsonl) is a small export to try. It was recorded by [`scripts/capture-traces.cjs`](../scripts/capture-traces.cjs), which runs small HTTP services on one machine with the OpenTelemetry JS SDK. Its database is a timed client span rather than a real database.

## Reading the result

Each value has a comment with its source:

| Tag | Meaning |
| --- | --- |
| `measured` | Computed from spans. |
| `inferred` | A judgement about what the spans mean. Check it. |
| `ASSUMED` | A placeholder. Traces do not record this, so replace it. |

Notes about the import, such as skipped spans, are printed to stderr and kept at the top of the file.

### Measured and inferred

| Field | How it is derived |
| --- | --- |
| `client.rps` | Requests that reach the entry service from outside, divided by the time they span. |
| `latency`, `variability` | Mean and coefficient of variation of the time a request spends outside downstream calls. Failed requests are left out when there are successful ones. For a dependency that sends no spans, the caller's client span is used, which includes the network. |
| `errorRate` | Share of requests that failed without a failed call below them. |
| `fanout` | Calls from one request to the same service that overlap in time. |
| `probability` | Set so that `fanout × probability` equals the observed calls per request. Up to five sequential calls to one service become separate steps. Longer runs are folded into one concurrent fan-out, with a warning. |
| `retries` | Inferred when a failed call is followed by the same operation from the same parent span. Measured when the later span also has `http.request.resend_count`. The value is the most retries seen, so the configured limit may be higher. |
| `backoff`, `backoffMultiplier` | Median waits between attempts. Jitter is already included in them. |
| `mode` | `parallel` when calls to different services overlap in more than half of the requests that make them. |
| `optional` | At least three requests saw this call fail, and all of them succeeded. |

`http.request.resend_count` alone does not count as a retry, because it also covers redirects and authentication challenges.

### Assumed

| Field | Placeholder |
| --- | --- |
| `concurrency` | Twice the average number of busy workers, at least 20. |
| `queue` | Ten times `concurrency`. |
| `timeout` | At least 1s, twice the observed p99, and enough to cover the timeouts below it. If attempts ended in a timeout error, their median duration is used. |
| `retryBudget`, `breaker`, `jitter`, `dropExpired` | Left off, which is the loadwake default. |
| `faults` | None. The file contains a commented example. |

## Sampling

Sampled traces make the rate too low. If spans carry a [sampling threshold](https://opentelemetry.io/docs/specs/otel/trace/tracestate-probability-sampling/) in `tracestate` (`ot=th:...`), the import corrects for it. Otherwise pass `--sampling` or `--rps`. Tail sampling that prefers slow or failed traces also skews latency and error rates, and the import cannot correct that.

## Finding dependencies

A client span is matched to the service that answered it. When no server span exists, the import tries in order:

1. `server.service.name`, or the older `service.peer.name` and `peer.service`.
2. `server.address` and `server.port`, or the host in `url.full`. If other calls to that address reached a traced service, it is that service. This keeps timed-out and refused calls attached to the right place.
3. `db.system.name` with `db.namespace`, `gen_ai.provider.name`, or `rpc.service`.

A client span with none of these counts as local time, and a note says how many there were.

## What the import cannot see

- **Retries inside one span.** The semantic conventions ask database and RPC clients to use one span for a call and all its retries. Such retries look like a slow call.
- **Retries that never happened.** If nothing failed during the capture, there is nothing to retry. A missing `retries` means none were seen, not that none are configured.
- **Asynchronous messaging.** Producer and consumer spans are skipped with a note, because loadwake models calls that wait for an answer.
- **Several entry points.** A topology has one client. The import covers traffic through one entry service and lists the others.
- **Cycles.** A call back to a service further up is dropped with a note, because loadwake cannot model it.
- **Network time** between two traced services is not part of either service's latency.
