# Architecture

loadwake has four layers. Each one is a pure function over plain data, so the CLI, the browser demo and the library all share the same engine.

## 1. Parser

`src/core/parse.ts` reads YAML or JSON, applies defaults, and validates the result. Every problem is collected and reported together with its path, for example `services.api.calls[1].timeout`. The parser rejects unknown fields, call cycles, references to missing services, oversized documents, and runs that would generate more than 200,000 client requests.

`serializeTopology` writes a normalized topology back to YAML, and the test suite checks that parsing the output reproduces the same model.

## 2. Static analysis

`src/core/analyze.ts` walks the call graph from the client and computes, for each service, the original request rate, the mean service time including downstream calls, and the offered concurrency from Little's law. It then reports:

| Finding | Meaning |
| --- | --- |
| `timeout-too-tight` | The caller gives up before the callee can finish its own work. |
| `timeout-inversion` | The caller's timeout is shorter than the callee's downstream budget, so retries pile onto a dependency that is still working. |
| `no-retry-budget` | Retries are unbounded, so a slowdown multiplies traffic. |
| `no-backoff`, `low-jitter` | Retries fire immediately or in synchronized waves. |
| `high-utilization` | Offered load is above the policy threshold, where queueing delay grows sharply. |
| `deep-queue` | The queue hides overload until requests are already past their deadlines. |
| `no-deadline-propagation` | The service keeps working on requests whose caller has already retried. |
| `amplification` | Stacked retries exceed the policy limit. |

## 3. Simulator

`src/core/simulate.ts` is a discrete-event simulation. Time advances from event to event rather than in fixed steps.

Events:

- `client` — a new request arrives. Inter-arrival times are exponential, so arrivals are a Poisson process.
- `arrive` — an attempt reaches a service. It starts immediately if a worker is free, joins the queue, or is rejected when the queue is full.
- `local` — local processing finishes. The service then issues its downstream calls, sequentially or in parallel.
- `timeout` — the caller stops waiting. The attempt may be retried after a backoff with optional jitter, subject to the retry budget and circuit breaker.
- `retry` — a retry attempt starts.
- `fault` — a fault begins or ends, changing capacity, latency, error rate or client load.

Each service has a concurrency limit and a bounded queue. Processing time is lognormal with a configurable coefficient of variation. When `dropExpired` is set, a service discards queued work whose caller has already given up; without it, abandoned work keeps consuming capacity, which is the mechanism that sustains a metastable failure.

The random number generator is mulberry32, seeded from the topology, so a run is reproducible across machines.

The simulator records per-bucket success rate, latency percentiles, utilization and retry amplification, plus per-service totals for attempts, timeouts, rejections and shed work.

## 4. Verdict, sweep and remediation

`verdict.ts` compares three windows: before the fault, during the fault, and the tail of the run. If the tail stays below `policy.minRecovery` after the fault has ended, the run is classified as metastable.

`sweep.ts` re-runs the simulation across a range of client loads and reports the highest load that still recovers and the lowest load that tips over.

`remediate.ts` applies one candidate change at a time — retry budgets, full jitter, circuit breakers, fewer retries, dropping expired work, shorter queues, more capacity — re-simulates, and ranks the results.

## Determinism and limits

Given the same topology and seed, every command produces the same numbers. That makes the verdict usable as a CI gate.

The model is deliberately simple. It does not represent connection pools, kernel accept queues, garbage collection pauses, or adaptive concurrency. Treat the output as a way to compare designs and to find retry amplification, then confirm with production measurements.
