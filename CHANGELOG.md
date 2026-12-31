# Changelog

## 0.3.0

- `loadwake import` builds a topology from OpenTelemetry traces in OTLP JSON or JSON Lines. It measures request rate, latency, error rate, fan-out and call probability, and infers retries, parallel calls and optional calls.
- Every imported value has a comment that says whether it was measured, inferred or assumed. Concurrency, queue sizes and timeouts are always marked `ASSUMED`, because traces do not record them.
- `--entry` picks the service that receives client traffic, and `--sampling` corrects the rate for sampled traces. A sampling threshold in `tracestate` is applied automatically.
- The library exports `importTraces`, `renderImport` and `parseOtlp`.
- An example export from services instrumented with the OpenTelemetry JS SDK, and the script that records it.

## 0.2.0

- `simulate --runs N` repeats a simulation over several seeds and reports the failure rate with a 95% confidence interval.
- `fix` searches for a combination of changes when no single change works.
- `--github` emits GitHub Actions annotations for `check` and `simulate`.
- Share links in the browser demo.
- CI for tests, the Docker build and demo deployment.

## 0.1.0

- Initial release.
