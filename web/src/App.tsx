import { useMemo, useState } from 'react';
import { analyze } from '../../src/core/analyze.js';
import { ConfigError, formatDuration, parseTopology } from '../../src/core/parse.js';
import { remediate, type RemediationReport } from '../../src/core/remediate.js';
import { simulate, type SimResult } from '../../src/core/simulate.js';
import { sweep, type SweepResult } from '../../src/core/sweep.js';
import { verdict, type Verdict } from '../../src/core/verdict.js';
import type { Analysis } from '../../src/core/analyze.js';
import type { Topology } from '../../src/core/model.js';
import { Chart } from './Chart.js';
import { EXAMPLES } from './examples.js';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

interface Outcome {
  topology: Topology;
  analysis: Analysis;
  simulation: SimResult;
  verdict: Verdict;
}

export function App() {
  const [yaml, setYaml] = useState(EXAMPLES[0]!.yaml);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
  const [fixes, setFixes] = useState<RemediationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const parse = (): Topology | null => {
    try {
      const t = parseTopology(yaml);
      setError(null);
      return t;
    } catch (e) {
      setError(e instanceof ConfigError ? e.message : String(e));
      return null;
    }
  };

  const runSim = () => {
    const t = parse();
    if (!t) return;
    setBusy(true);
    setSweepResult(null);
    setFixes(null);
    // Yield so the button state paints before the simulation blocks the thread.
    setTimeout(() => {
      try {
        const simulation = simulate(t);
        setOutcome({ topology: t, analysis: analyze(t), simulation, verdict: verdict(t, simulation) });
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    }, 0);
  };

  const runSweep = () => {
    const t = parse();
    if (!t) return;
    setBusy(true);
    setTimeout(() => {
      try {
        setSweepResult(sweep(t, { steps: 8 }));
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    }, 0);
  };

  const runFixes = () => {
    const t = parse();
    if (!t) return;
    setBusy(true);
    setTimeout(() => {
      try {
        setFixes(remediate(t));
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    }, 0);
  };

  const findings = useMemo(() => outcome?.analysis.findings ?? [], [outcome]);

  return (
    <>
      <header>
        <h1>loadwake</h1>
        <p className="lede">
          Describe a service call graph with its timeouts, retries and capacity. loadwake checks the configuration, simulates a fault, and tells you whether
          retries keep the system down after the trigger is gone. Everything runs in your browser.
        </p>
      </header>
      <main>
        <div>
          <section className="panel">
            <h2>Topology</h2>
            <div className="row">
              <select
                aria-label="Load an example"
                onChange={(e) => {
                  const found = EXAMPLES.find((x) => x.id === e.target.value);
                  if (found) {
                    setYaml(found.yaml);
                    setOutcome(null);
                    setSweepResult(null);
                    setFixes(null);
                    setError(null);
                  }
                }}
              >
                {EXAMPLES.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.label}
                  </option>
                ))}
              </select>
              <button className="primary" onClick={runSim} disabled={busy}>
                Simulate
              </button>
              <button onClick={runSweep} disabled={busy}>
                Sweep load
              </button>
              <button onClick={runFixes} disabled={busy}>
                Find fixes
              </button>
            </div>
            <textarea aria-label="Topology YAML" spellCheck={false} value={yaml} onChange={(e) => setYaml(e.target.value)} />
          </section>
          {error && <pre className="error-box">{error}</pre>}
        </div>

        <div>
          {outcome && (
            <>
              <section className="panel">
                <h2>Verdict</h2>
                <div className={`verdict ${outcome.verdict.kind}`}>{outcome.verdict.kind}</div>
                <p>{outcome.verdict.summary}</p>
                <div className="metrics">
                  <div className="metric">
                    <span>Client success</span>
                    <strong>{pct(outcome.simulation.client.success)}</strong>
                  </div>
                  <div className="metric">
                    <span>After the fault</span>
                    <strong>{pct(outcome.verdict.recoverySuccess)}</strong>
                  </div>
                  <div className="metric">
                    <span>p99 latency</span>
                    <strong>{formatDuration(outcome.simulation.client.p99)}</strong>
                  </div>
                  <div className="metric">
                    <span>Peak amplification</span>
                    <strong>{outcome.verdict.peakAmplification.toFixed(2)}x</strong>
                  </div>
                </div>
              </section>

              <section className="panel">
                <h2>Timeline</h2>
                <Chart timeline={outcome.simulation.timeline} duration={outcome.simulation.duration} faults={outcome.topology.simulation.faults} />
                <div className="legend">
                  <span>
                    <i style={{ background: '#4cc2ff' }} />
                    success rate
                  </span>
                  <span>
                    <i style={{ background: '#d29922' }} />
                    retry amplification
                  </span>
                  <span>
                    <i style={{ background: '#f85149' }} />
                    fault window
                  </span>
                </div>
              </section>

              <section className="panel">
                <h2>Services</h2>
                <table>
                  <thead>
                    <tr>
                      <th>Service</th>
                      <th>Attempts</th>
                      <th>Amplification</th>
                      <th>Timeouts</th>
                      <th>Rejected</th>
                      <th>Shed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {outcome.simulation.services.map((s) => (
                      <tr key={s.name}>
                        <td>{s.name}</td>
                        <td>{s.attempts}</td>
                        <td>{s.amplification.toFixed(2)}x</td>
                        <td>{s.timedOut}</td>
                        <td>{s.rejected}</td>
                        <td>{s.shed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <section className="panel">
                <h2>Static findings</h2>
                {findings.length === 0 ? (
                  <p>No findings.</p>
                ) : (
                  <ul className="findings">
                    {findings.map((f, i) => (
                      <li key={i} className={f.severity}>
                        <strong>{f.title}</strong>
                        <p>{f.detail}</p>
                        {f.fix && <p>Fix: {f.fix}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}

          {sweepResult && (
            <section className="panel">
              <h2>Load sweep</h2>
              <p>
                Safe up to {sweepResult.safeRps ?? 'below the swept range'} req/s; tips over at {sweepResult.tippingRps ?? 'no swept point'} req/s.
              </p>
              <table>
                <thead>
                  <tr>
                    <th>Load</th>
                    <th>Recovered</th>
                    <th>p99</th>
                    <th>Amplification</th>
                    <th>Verdict</th>
                  </tr>
                </thead>
                <tbody>
                  {sweepResult.points.map((p) => (
                    <tr key={p.rps}>
                      <td>{p.rps} req/s</td>
                      <td>{pct(p.recoverySuccess)}</td>
                      <td>{formatDuration(p.p99)}</td>
                      <td>{p.amplification.toFixed(2)}x</td>
                      <td>{p.verdict}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {fixes && (
            <section className="panel">
              <h2>Remediation search</h2>
              <p>
                Baseline: {fixes.baseline.verdict} at {pct(fixes.baseline.recoverySuccess)} after the fault.
              </p>
              <table>
                <thead>
                  <tr>
                    <th>Change</th>
                    <th>Verdict</th>
                    <th>Recovered</th>
                    <th>p99</th>
                    <th>Fixes</th>
                  </tr>
                </thead>
                <tbody>
                  {fixes.results.map((r) => (
                    <tr key={r.id}>
                      <td title={r.change}>{r.title}</td>
                      <td>{r.verdict}</td>
                      <td>{pct(r.recoverySuccess)}</td>
                      <td>{formatDuration(r.p99)}</td>
                      <td>{r.fixes ? 'yes' : 'no'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p>{fixes.best ? `Recommended: ${fixes.best.title}. ${fixes.best.change}` : 'No single change restores recovery; combine fixes or add capacity.'}</p>
            </section>
          )}

          {!outcome && !sweepResult && !fixes && !error && (
            <section className="panel">
              <h2>Getting started</h2>
              <p>
                Pick an example and press <strong>Simulate</strong>. The fragile checkout recovers from nothing: a ten second slowdown in the payment provider
                leaves it failing long after the provider is healthy again. The hardened version survives the same fault.
              </p>
            </section>
          )}
        </div>
      </main>
      <footer>
        loadwake is open source under the MIT license.{' '}
        <a href="https://github.com/singhsamjot/loadwake">Source, CLI and documentation on GitHub</a>.
      </footer>
    </>
  );
}
