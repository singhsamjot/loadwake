# loadwake

Find retry storms and metastable failures in a service call graph before they ship.

A service can look healthy, survive a brief slowdown, and then stay down after the slowdown ends. The usual cause is retries: callers time out, retry, and the extra load keeps the dependency slow, which causes more timeouts. loadwake models that loop. You describe services, timeouts, retries, queues and capacity in YAML. It checks the configuration, simulates a fault, and tells you whether the system recovers or stays stuck.

**[Live demo](https://singhsamjot.github.io/loadwake/)** · runs entirely in the browser

## What it does

- **Static checks** for timeout inversions, retries without backoff or jitter, missing retry budgets, deep queues, and services running too close to capacity.
- **Deterministic simulation** of the call graph, including timeouts, retries, retry budgets, circuit breakers, queues, and faults that cut capacity or add latency.
- **Metastability verdict**: healthy, degraded, metastable, or collapsed, based on whether success returns after the trigger is removed.
- **Load sweep** that finds the request rate where the system tips over.
- **Remediation search** that re-simulates candidate fixes (retry budgets, jitter, breakers, deadline propagation, shorter queues, more capacity) and ranks the ones that restore recovery.

## Quick start

```bash
npx loadwake check examples/checkout.yaml
npx loadwake simulate examples/checkout.yaml
npx loadwake sweep examples/checkout.yaml
npx loadwake fix examples/checkout.yaml
npx loadwake report examples/checkout.yaml --out report.md
```

From a clone:

```bash
git clone https://github.com/singhsamjot/loadwake.git
cd loadwake
npm install
npm run check
node dist/cli.js simulate examples/checkout.yaml
```

The fragile checkout example fails to recover from a 12 second slowdown in the payment provider. The hardened example, with retry budgets, jitter, breakers and deadline propagation, survives the same fault.

```text
$ loadwake simulate examples/checkout.yaml
  verdict        metastable
  Metastable failure: success falls to 56.3% during the fault and is still 0.0% at the end of the run, long after the trigger was removed.

$ loadwake simulate examples/checkout-hardened.yaml
  verdict        degraded
  The fault drops success to 26.3%, and the system recovers to 100.0% within 4.0s.
```

## Topology format

```yaml
name: checkout
client:
  rps: 90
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
        retryBudget: 0.1   # optional
        breaker: true      # optional
  provider:
    concurrency: 12
    latency: 60ms
    dropExpired: true      # stop working on requests whose caller gave up
simulation:
  duration: 60s
  seed: 7
  faults:
    - service: provider
      start: 15s
      duration: 12s
      capacity: 0.2        # 20% of normal concurrency
      latency: 4           # 4x normal latency
policy:
  maxAmplification: 8
  minRecovery: 0.95
  failOn: error
```

Durations accept `ms`, `s` and `m`. Unknown fields are rejected so typos fail loudly. See [docs/topology.md](docs/topology.md) and [docs/schema.json](docs/schema.json).

## Architecture

```mermaid
flowchart LR
  yaml[Topology YAML] --> parse[Parser and validator]
  parse --> analyze[Static analysis]
  parse --> sim[Discrete-event simulator]
  sim --> verdict[Metastability verdict]
  sim --> sweep[Load sweep]
  sim --> fix[Remediation search]
  analyze --> cli[CLI and reports]
  verdict --> cli
  sweep --> cli
  fix --> cli
  analyze --> web[Browser demo]
  verdict --> web
```

The simulator is a single-threaded event loop with a binary heap, a seeded PRNG, and per-service concurrency and queues. The same seed always produces the same run, so a verdict can be checked into CI. Details are in [docs/architecture.md](docs/architecture.md).

## CI

`loadwake check` and `loadwake simulate` exit with status 1 when the policy fails, so a topology file can gate a pull request:

```yaml
- run: npx loadwake simulate topology.yaml
```

## Library

```ts
import { parseTopology, run } from 'loadwake';

const report = run(parseTopology(yaml));
console.log(report.verdict.kind, report.verdict.summary);
```

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run dev        # serves the browser demo on http://127.0.0.1:5173
```

## Limits

loadwake is a model, not a load test. Latencies are lognormal, arrivals are Poisson, and a service is a concurrency limit plus a queue. Use it to compare designs and catch retry amplification, then confirm with real traffic. It does not model connection pools, kernel queues, or adaptive concurrency controllers.

## License

MIT. See [LICENSE](LICENSE).
