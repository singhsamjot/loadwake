export * from './core/model.js';
export * from './core/parse.js';
export * from './core/analyze.js';
export * from './core/simulate.js';
export * from './core/verdict.js';
export * from './core/sweep.js';
export * from './core/ensemble.js';
export * from './core/remediate.js';
export * from './core/otlp.js';
export * from './core/otlp-metrics.js';
export * from './core/import.js';
export * from './core/import-metrics.js';
export * from './core/import-otlp.js';
export { Rng } from './core/rng.js';

import { analyze, type Analysis } from './core/analyze.js';
import type { Topology } from './core/model.js';
import { simulate, type SimResult } from './core/simulate.js';
import { verdict, type Verdict } from './core/verdict.js';

export interface Report {
  topology: string;
  analysis: Analysis;
  simulation: SimResult;
  verdict: Verdict;
}

/** Run static analysis and one simulation, and return everything a report needs. */
export function run(t: Topology, seed?: number): Report {
  const simulation = simulate(t, seed !== undefined ? { seed } : {});
  return { topology: t.name, analysis: analyze(t), simulation, verdict: verdict(t, simulation) };
}
