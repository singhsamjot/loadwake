# Contributing

Thanks for considering a contribution.

## Setup

```bash
git clone https://github.com/singhsamjot/loadwake.git
cd loadwake
npm install
npm run check
```

`npm run check` runs the type checker, the test suite and the build.

## Making a change

1. Open an issue first for anything larger than a small fix, so the approach can be agreed.
2. Keep the engine deterministic. A change that makes the same seed produce different results needs a clear reason and an updated test.
3. Add or update tests for behavior changes. Parser changes need a test that shows the error message.
4. Update `docs/topology.md` and `docs/schema.json` when the topology format changes.
5. Run `npm run check` before opening a pull request.

## Reporting a bug

Include the topology file, the command you ran, the output you saw and the output you expected. Because runs are seeded, a topology file is usually enough to reproduce a simulation result.

## Code of conduct

Be respectful and assume good faith. Harassment of any kind is not tolerated.
