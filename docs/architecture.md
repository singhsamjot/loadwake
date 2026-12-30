# Architecture

The engine in `src/core` is a set of pure functions over plain data. The CLI, the browser demo and the library all run the same code.

## Parser

`parse.ts` reads YAML or JSON, applies defaults and validates. Problems are collected and reported together with their paths, such as `services.api.calls[1].timeout`. `serializeTopology` writes the model back out, and the tests check that every example round-trips.

## Static analysis

`analyze.ts` walks the graph in topological order and computes, per service:

- **Request rate**, scaled by `fanout` and `probability` along every path.
- **Service time**, local latency plus downstream calls (summed when sequential, the maximum when parallel).
- **Utilization**, from Little's law: `rps × service time ÷ concurrency`.
- **Worst-case amplification**, the product of `1 + retries` along each path. A retry budget caps an edge at `1 + min(retries, retryBudget)`.

| Finding | Severity | Condition |
| --- | --- | --- |
| `amplification` | error | Worst-case amplification exceeds `policy.maxAmplification`. |
| `timeout-too-tight` | error | Timeout is under 1.5× the callee's typical service time. |
| `high-utilization` | warning, error at 100% | Utilization exceeds `policy.maxUtilization`. |
| `timeout-inversion` | warning | The caller waits less than one attempt at the callee's own calls. |
| `no-retry-budget` | warning | An edge retries without a budget. |
| `no-backoff`, `low-jitter` | warning | Retries are immediate or synchronized. |
| `deep-queue` | warning | Queue holds more than 20× concurrency. |
| `no-breaker` | info | Unbudgeted retries without a circuit breaker. |
| `no-deadline-propagation` | info | A retried service keeps working after callers give up. |

## Simulator

`simulate.ts` is a discrete-event simulation driven by a binary heap ordered by time and insertion sequence.

- **Arrivals** follow a Poisson process. Arrivals use their own random stream, so two policies compared with the same seed see the same traffic.
- **Services** have a fixed number of workers and a bounded FIFO queue. A request holds its worker for its whole lifetime, including time spent waiting on downstream calls. This is the thread-per-request model, and it reproduces worker exhaustion spreading upstream.
- **Latency** is lognormal with the configured mean and coefficient of variation.
- **Timeouts** end the caller's wait. By default the callee keeps working on the abandoned attempt.
- **`dropExpired`** models deadline propagation. The service discards work at dequeue and before each downstream call if any caller up the chain has given up, and it stops retrying on behalf of that work.
- **Retries** apply to errors, timeouts and rejections, with exponential backoff and jitter.
- **Retry budgets** are token buckets. Each first attempt adds `retryBudget` tokens and each retry spends one. The bucket holds about ten seconds of credit.
- **Circuit breakers** open when the failure ratio in a sliding window reaches the threshold. After the cooldown a single probe is let through.
- **Faults** compose. Overlapping multipliers multiply and the highest error rate wins.

### Metrics

Outcomes and attempts are attributed to the time bucket in which the originating client request started. Amplification at a service is the number of attempts divided by the traffic expected with no retries anywhere in the graph, so retries caused upstream are counted and a draining queue is not mistaken for a storm.

## Verdict

| Verdict | Condition |
| --- | --- |
| `healthy` | Success stays above `minRecovery` throughout. |
| `degraded` | Success dips during or after the fault and recovers. |
| `metastable` | Healthy before the fault, still below `minRecovery` in the last 15% of the run. |
| `collapsed` | Below `minRecovery` before any fault. |

Leave enough time after the last fault for a slow but genuine recovery. A run that ends too early can report a slow recovery as metastable.

Near the tipping point, outcomes vary with the seed. `ensemble.ts` repeats the run over consecutive seeds and reports the failure rate with a 95% Wilson score interval.

## Sweep and remediation

`sweep.ts` reruns the simulation across a range of loads. `remediate.ts` tries one change at a time, ordered from least to most invasive, and recommends the first that restores recovery. When none works alone, a greedy search combines up to three changes and then drops any that turn out to be unnecessary.

## Limits

The model leaves out connection pools, autoscaling, caches, garbage collection pauses, hedged requests and adaptive concurrency. For asynchronous services that do not hold a worker while waiting downstream, set `concurrency` high and let the constrained dependency carry the limit.
