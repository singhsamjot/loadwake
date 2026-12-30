import { analyze } from '../../src/core/analyze.js';
import { parseTopology } from '../../src/core/parse.js';
import { remediate } from '../../src/core/remediate.js';
import { simulate } from '../../src/core/simulate.js';
import { sweep } from '../../src/core/sweep.js';
import { verdict } from '../../src/core/verdict.js';

export type Job = 'simulate' | 'sweep' | 'fix';

export interface Request {
  job: Job;
  yaml: string;
}

/** Keep interactive runs short enough for a browser tab. */
const BROWSER_LIMIT = 40_000;

function execute({ job, yaml }: Request) {
  const topology = parseTopology(yaml);
  if ((topology.client.rps * topology.simulation.duration) / 1000 > BROWSER_LIMIT) {
    throw new Error(`The browser demo is limited to ${BROWSER_LIMIT} requests per run. Scale rps and concurrency down, or use the CLI.`);
  }
  if (job === 'sweep') return sweep(topology, { steps: 8 });
  if (job === 'fix') return remediate(topology);
  const simulation = simulate(topology);
  return { topology, analysis: analyze(topology), simulation, verdict: verdict(topology, simulation) };
}

self.onmessage = (e: MessageEvent<Request>) => {
  try {
    self.postMessage({ job: e.data.job, result: execute(e.data) });
  } catch (err) {
    self.postMessage({ job: e.data.job, error: err instanceof Error ? err.message : String(err) });
  }
};
