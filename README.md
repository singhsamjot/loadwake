<p align="center"><img src="web/logo.svg" width="64" alt="loadwake logo"></p>

<h1 align="center">loadwake</h1>

<p align="center"><a href="https://github.com/singhsamjot/loadwake/actions/workflows/ci.yml"><img src="https://github.com/singhsamjot/loadwake/actions/workflows/ci.yml/badge.svg" alt="CI status"></a></p>

<p align="center"><b>Find retry storms and metastable failures in your service graph before they ship.</b></p>

<p align="center">
  <a href="https://singhsamjot.github.io/loadwake/">Live demo</a> ·
  <a href="docs/topology.md">Topology reference</a> ·
  <a href="docs/architecture.md">How it works</a>
</p>

A service can look healthy, hit a brief slowdown, and stay down long after the slowdown ends. Retries are a common cause. Callers time out and retry, the extra load keeps the dependency slow, and that causes more timeouts. This is a [metastable failure](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf).

loadwake lets you describe services, timeouts, retries, queues and capacity in YAML. It checks the configuration, simulates a fault, reports whether the system recovers, and tests which fix would help.

![The loadwake demo showing a checkout system that stays down after a 12 second fault](docs/images/demo.png)

## What it does

- **Static checks** for compounded retry amplification, timeout inversions, missing retry budgets, deep queues and services running near capacity.
- **Deterministic simulation** of timeouts, backoff and jitter, retry budgets, circuit breakers, deadline propagation, fan-out and overlapping faults.
- **A verdict** of `healthy`, `degraded`, `metastable` or `collapsed`, based on whether success returns after the trigger is removed.
- **Load sweep** that finds the traffic level where the system stops recovering.
- **Fix search** that simulates each candidate change and recommends the least invasive one, or combination, that works.
- **Multi-seed runs** that report how often a design fails near its tipping point.
- **Trace and metrics import** that builds a first topology from OpenTelemetry data and marks what it had to assume.
- **Shareable links** in the browser demo, with the topology compressed into the URL.

## Quick start

Requires Node.js 22.12 or later.

```bash
git clone https://github.com/singhsamjot/loadwake.git
cd loadwake
npm ci
npm link

loadwake simulate examples/checkout.yaml
```

In this example a payment provider slows down for 12 seconds. Every layer retries without a budget, and the system never comes back:

```text
$ loadwake simulate examples/checkout.yaml
  verdict        metastable
  Metastable failure: success is still 0.0% at the end of the run, 63s after the trigger was removed.
  baseline 100.0%   during fault 0.6%   after fault 0.0%
  success  ██████████▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁
```

The same services, with the same capacity and a safer retry policy, recover:

```text
$ loadwake simulate examples/checkout-hardened.yaml
  verdict        degraded
  The fault drops success to 1.2% on average, and the system recovers to 100.0% within 5.3s.
  success  ██████████▁▁▁▁▁▁▁▁▁▁████████████████████████████████████████
```

### Docker

```bash
docker build -t loadwake .
docker run --rm -v "$PWD:/work" loadwake simulate examples/checkout.yaml
```

## Start from real traces

`loadwake import` reads an OpenTelemetry export (OTLP JSON) and writes a topology with the services, calls, rates and latencies it finds:

```bash
loadwake import examples/traces/checkout.jsonl --out topology.yaml
```

Part of the result:

```yaml
  payments:
    concurrency: 20 # ASSUMED: set the worker or connection limit. This load keeps about 0.3 busy
    queue: 200 # ASSUMED: set the queue or backlog limit
    latency: 11.8ms # measured: mean time outside downstream calls, 40 requests
    variability: 0.14 # measured: coefficient of variation of the same samples
    calls:
      - to: card-processor.shop.internal # measured: 40 calls, p99 77.2ms per attempt
        timeout: 1s # ASSUMED: no timeout seen. Set the client timeout
        retries: 2 # inferred: 4 calls retried, at most 2 times, judged from repeats of a failed call. The configured limit may be higher
        backoff: 41.3ms # measured: median wait before the first retry, after any jitter
```

Traces do not record concurrency limits, queue sizes or timeouts. Replace the values marked `ASSUMED` and add a fault before you trust a verdict. [Importing traces](docs/importing-traces.md) covers how to export them, how each value is derived and what the import cannot see.

## Start from metrics

The same command reads an OpenTelemetry metrics export. Duration metrics give the call graph, rate and latency. A concurrency or queue limit is used only when the export records that limit, for example `jvm.executor.thread.limit` or `jvm.executor.queue.capacity`. Active-request counts and the current queue size are occupancy, not limits, so those fields stay `ASSUMED`. Timeouts stay `ASSUMED` because metrics record timeout errors, not the configured timeout.

```bash
loadwake import examples/metrics/checkout.json --out topology.yaml
```

`examples/metrics/checkout.json` is a small illustrative OTLP document written for this repository. It is not a production export. [Importing metrics](docs/importing-metrics.md) lists the metrics that are read and the ones that are ignored.

## Commands

| Command | Purpose |
| --- | --- |
| `loadwake check <file>` | Static analysis of timeouts, retries and capacity |
| `loadwake simulate <file>` | Run the simulation and print a verdict |
| `loadwake simulate <file> --runs 20 [--max-failure 0.1]` | Repeat over several seeds and report the failure rate with a 95% interval |
| `loadwake sweep <file> [--from N --to N --steps N]` | Find the load where recovery fails |
| `loadwake fix <file> [--apply fixed.yaml]` | Rank candidate fixes and optionally write the fixed topology |
| `loadwake report <file> [--out report.md]` | Full Markdown report |
| `loadwake fmt <file>` | Normalize a topology file |
| `loadwake import <export> [--entry SERVICE] [--sampling 0.1]` | Build a topology from OpenTelemetry traces or metrics |

Every analysis command accepts `--json`, `--seed`, `--rps` and `--out`. Use `-` to read from stdin. Exit code `0` means the policy passed, `1` means it failed, and `2` means invalid input.

## Topology format

```yaml
name: checkout
client:
  rps: 110
  call: { to: api, timeout: 3s, retries: 3, backoff: 20ms }
services:
  api:
    concurrency: 48
    queue: 960
    latency: 10ms
    calls:
      - to: provider
        timeout: 1500ms
        retries: 3
        backoff: 10ms
        jitter: 1
        retryBudget: 0.1   # retries limited to 10% of traffic
        breaker: true
  provider:
    concurrency: 12
    latency: 60ms
    dropExpired: true      # stop work once the caller has given up
simulation:
  duration: 90s
  seed: 7
  faults:
    - { service: provider, start: 15s, duration: 12s, capacity: 0.2, latency: 4 }
policy:
  maxAmplification: 8
  minRecovery: 0.95
```

Unknown fields are rejected. See the [topology reference](docs/topology.md), the [JSON Schema](docs/schema.json) and the [examples](examples), which include an LLM gateway and a fan-out read path.

## Use in CI

Keep a topology file next to your service configuration and fail the pull request when a change makes the system fragile:

```yaml
- uses: actions/checkout@v7
  with: { repository: singhsamjot/loadwake, path: .loadwake }
- run: npm ci --prefix .loadwake
- run: node .loadwake/dist/cli.js check ops/topology.yaml --github
- run: node .loadwake/dist/cli.js simulate ops/topology.yaml --github
```

`--github` turns findings into annotations on the matching lines of the pull request.

## Architecture

```mermaid
flowchart LR
  traces[OpenTelemetry traces] --> import[Trace and metrics import]
  metrics[OpenTelemetry metrics] --> import
  import --> yaml[Topology YAML]
  yaml --> parse[Parser]
  parse --> analyze[Static analysis]
  parse --> sim[Discrete-event simulator]
  sim --> verdict[Verdict]
  sim --> sweep[Load sweep]
  sim --> fix[Fix search]
  analyze --> out[CLI, library and browser demo]
  verdict --> out
  sweep --> out
  fix --> out
```

The engine has no I/O and one runtime dependency, a YAML parser. The browser demo runs the same engine in a Web Worker. [docs/architecture.md](docs/architecture.md) covers the model and its assumptions.

## Library

```ts
import { parseTopology, run, remediate } from 'loadwake';

const topology = parseTopology(yaml);
const { verdict, analysis } = run(topology);
if (verdict.kind === 'metastable') console.log(remediate(topology).best);
```

## Development

```bash
npm ci
npm run check   # typecheck, test and build
npm run dev     # demo on http://127.0.0.1:5173
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Limits

loadwake is a model. Arrivals are Poisson, latencies are lognormal, and each request holds a worker while it waits on downstream calls. Use it to compare designs and catch retry amplification, then confirm with real load tests.

An imported topology is a starting point. Its measured values describe the traffic in the export, and its assumed values are placeholders.

## Related work

- Bronson et al., [Metastable Failures in Distributed Systems](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf), HotOS 2021
- [bluebell](https://github.com/Blueprint-UServices/bluebell), which searches for metastable failures in microservice systems

## License

[MIT](LICENSE)
