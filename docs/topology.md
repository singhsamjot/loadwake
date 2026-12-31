# Topology reference

A topology is a YAML or JSON document. You can write it by hand or generate a first version from [OpenTelemetry traces](importing-traces.md) or [metrics](importing-metrics.md). Durations are strings with a unit: `250ms`, `2s`, `1.5m`. A bare number is interpreted as milliseconds.

## Top level

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | `untitled` | Name shown in reports. |
| `description` | empty | Free text. |
| `client` | required | Traffic source. |
| `services` | required | Map of service name to service definition. |
| `simulation` | see below | Run length, seed and faults. |
| `policy` | see below | Thresholds used for exit codes and the verdict. |

## client

| Field | Default | Meaning |
| --- | --- | --- |
| `rps` | `50` | Mean requests per second. Arrivals are Poisson. |
| `call` | required | The call the client makes. Same fields as a service call, except `fanout` and `optional`. |

## service

| Field | Default | Meaning |
| --- | --- | --- |
| `concurrency` | `20` | Requests in flight at the same time. A request holds its slot while waiting on downstream calls. |
| `queue` | `concurrency * 10` | Requests allowed to wait. Further arrivals are rejected. |
| `latency` | `20ms` | Mean local processing time, before downstream calls. |
| `variability` | `0.3` | Coefficient of variation of local processing time. |
| `errorRate` | `0` | Probability that a request fails on its own. |
| `dropExpired` | `false` | Drop work, and stop retrying, once any upstream caller has given up. |
| `mode` | `sequential` | `sequential` or `parallel` downstream calls. |
| `calls` | `[]` | Downstream calls. |

## call

| Field | Default | Meaning |
| --- | --- | --- |
| `to` | required | Target service. |
| `timeout` | `1s` | Per-attempt timeout. |
| `retries` | `0` | Additional attempts after the first, at most 10. |
| `backoff` | `0` | Delay before the first retry. |
| `backoffMultiplier` | `2` | Backoff growth per retry. |
| `jitter` | `0` | `0` is a fixed delay, `1` is full jitter. |
| `retryBudget` | none | Retry tokens added per original request. `0.1` allows retries up to 10% of traffic. The bucket holds about ten seconds of credit. |
| `breaker` | none | `true` for defaults, or `{ threshold: 0.5, minRequests: 20, window: 5s, cooldown: 5s }`. |
| `fanout` | `1` | Concurrent calls issued per parent request. |
| `probability` | `1` | Chance that a parent request makes this call. |
| `optional` | `false` | A failed optional call does not fail the parent. |

## simulation

| Field | Default | Meaning |
| --- | --- | --- |
| `duration` | `60s` | Run length, at least `5s`. |
| `seed` | `42` | PRNG seed. |
| `faults` | `[]` | Up to 20 faults. |

A fault has `service`, `start`, `duration`, and any of `capacity` (multiplier on concurrency), `latency` (multiplier), `errorRate` (absolute) and `load` (multiplier on client rps). A load-only fault can omit `service`. A fault must end before the simulation does, and overlapping faults combine.

## policy

| Field | Default | Meaning |
| --- | --- | --- |
| `maxAmplification` | `8` | Worst-case retry amplification allowed by `check`. |
| `maxUtilization` | `0.8` | Utilization above which `check` warns. |
| `minRecovery` | `0.95` | Success ratio required after a fault to count as recovered. |
| `failOn` | `error` | `error`, `warning` or `never`. Controls the exit code of `check`. `never` also disables failing exit codes for the other commands. |

## Limits

| Limit | Value |
| --- | --- |
| Document size | 256 KiB |
| Services | 100 |
| Calls per service | 32 |
| Retries per call | 10 |
| Fan-out | 50 |
| Client requests per run | 200,000 |
