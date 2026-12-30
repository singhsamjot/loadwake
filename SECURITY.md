# Security policy

## Supported versions

The latest release on the `main` branch receives security fixes.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub Security Advisories on this repository, rather than in a public issue. Include the topology or input that triggers the problem, the loadwake version, and the impact you observed.

## Scope and hardening

loadwake parses untrusted topology files, so the parser is written defensively:

- Documents larger than 256 KiB are rejected before parsing.
- YAML alias expansion is capped, which blocks billion-laughs style expansion.
- Service names that collide with object prototype keys are rejected.
- Service count, call count, retries, fan-out, fault count and total simulated requests are all bounded, and the simulator stops after a fixed event budget.
- The CLI reads only the file path it is given and writes only to the paths passed to `--out` and `--apply`.

The browser demo runs the engine locally and makes no network requests with the topology you paste. Simulations run in a Web Worker with a time limit, and the page sets a restrictive Content Security Policy.
