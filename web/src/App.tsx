import { useCallback, useEffect, useRef, useState } from 'react';
import type { Analysis } from '../../src/core/analyze.js';
import type { Topology } from '../../src/core/model.js';
import { formatDuration, parseTopology, serializeTopology } from '../../src/core/parse.js';
import { applyFix, type RemediationReport } from '../../src/core/remediate.js';
import { decodeShare, encodeShare } from '../../src/core/share.js';
import type { SimResult } from '../../src/core/simulate.js';
import type { SweepResult } from '../../src/core/sweep.js';
import { isFailure, type Verdict } from '../../src/core/verdict.js';
import { Chart } from './Chart.js';
import { EXAMPLES } from './examples.js';
import type { Job } from './worker.js';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const JOB_TIMEOUT = 20_000;

interface Outcome {
  topology: Topology;
  analysis: Analysis;
  simulation: SimResult;
  verdict: Verdict;
}

const initial = EXAMPLES.find((e) => `#${e.id}` === location.hash) ?? EXAMPLES[0]!;
const shared = location.hash.startsWith('#t=') ? location.hash.slice(3) : null;

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="metric">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function App() {
  const [example, setExample] = useState(shared ? '' : initial.id);
  const [copied, setCopied] = useState<string | null>(null);
  const [yaml, setYaml] = useState(shared ? '' : initial.yaml);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
  const [fixes, setFixes] = useState<{ report: RemediationReport; source: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Job | null>(null);
  const worker = useRef<Worker | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const stop = useCallback(() => {
    worker.current?.terminate();
    worker.current = null;
    clearTimeout(timer.current);
  }, []);

  const run = useCallback(
    (job: Job, source: string) => {
      stop();
      setError(null);
      setBusy(job);
      if (job === 'simulate') {
        setSweepResult(null);
        setFixes(null);
      }
      const fail = (message: string) => {
        stop();
        setBusy(null);
        setError(message);
      };
      const w = new Worker('./worker.js', { type: 'module' });
      worker.current = w;
      timer.current = setTimeout(() => fail('This run took too long for the browser. Lower rps, shorten the duration, or use the CLI.'), JOB_TIMEOUT);
      w.onerror = () => fail('The simulation worker failed to start.');
      w.onmessage = (e) => {
        if (e.data.error) return fail(e.data.error);
        stop();
        setBusy(null);
        if (job === 'simulate') setOutcome(e.data.result);
        if (job === 'sweep') setSweepResult(e.data.result);
        if (job === 'fix') setFixes({ report: e.data.result, source });
      };
      w.postMessage({ job, yaml: source });
    },
    [stop],
  );

  useEffect(() => {
    if (!shared) {
      run('simulate', initial.yaml);
      return stop;
    }
    let live = true;
    decodeShare(shared).then(
      (text) => {
        if (!live) return;
        setYaml(text);
        run('simulate', text);
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
      stop();
    };
    return stop;
  }, [run, stop]);

  const choose = (id: string) => {
    const found = EXAMPLES.find((x) => x.id === id);
    if (!found) return;
    history.replaceState(null, '', `#${id}`);
    setExample(id);
    setYaml(found.yaml);
    run('simulate', found.yaml);
  };

  const apply = (id: string) => {
    if (!fixes) return;
    const next = serializeTopology(applyFix(parseTopology(fixes.source), id));
    setYaml(next);
    run('simulate', next);
  };

  const share = async () => {
    const url = `${location.origin}${location.pathname}#t=${await encodeShare(yaml)}`;
    history.replaceState(null, '', url);
    try {
      await navigator.clipboard.writeText(url);
      setCopied('Link copied');
    } catch {
      setCopied('Link is in the address bar');
    }
    setTimeout(() => setCopied(null), 2500);
  };

  const findings = outcome?.analysis.findings ?? [];

  return (
    <>
      <header>
        <div className="brand">
          <img src="./logo.svg" alt="" width={32} height={32} />
          <h1>loadwake</h1>
          <a href="https://github.com/singhsamjot/loadwake">GitHub</a>
        </div>
        <p className="lede">
          Describe a service call graph, inject a fault, and see whether retries keep the system down after the trigger is gone. Everything runs in your
          browser.
        </p>
      </header>
      <main>
        <aside>
          <section className="panel">
            <h2>Topology</h2>
            <select aria-label="Example topology" value={example} onChange={(e) => choose(e.target.value)}>
              {example === '' && <option value="">Shared topology</option>}
              {EXAMPLES.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </select>
            <div className="row">
              <button className="primary" onClick={() => run('simulate', yaml)} disabled={!!busy}>
                {busy === 'simulate' ? 'Simulating…' : 'Simulate'}
              </button>
              <button onClick={() => run('sweep', yaml)} disabled={!!busy}>
                {busy === 'sweep' ? 'Sweeping…' : 'Sweep load'}
              </button>
              <button onClick={() => run('fix', yaml)} disabled={!!busy}>
                {busy === 'fix' ? 'Searching…' : 'Find fixes'}
              </button>
              <button onClick={share} disabled={!yaml}>
                {copied ?? 'Share'}
              </button>
            </div>
            {error && (
              <pre className="error-box" role="alert">
                {error}
              </pre>
            )}
            <textarea aria-label="Topology YAML" spellCheck={false} value={yaml} onChange={(e) => setYaml(e.target.value)} />
          </section>
        </aside>

        <div className="results" aria-live="polite">
          {outcome && (
            <>
              <section className={`panel verdict-panel ${outcome.verdict.kind}`}>
                <h2>Verdict</h2>
                <div className={`verdict ${outcome.verdict.kind}`}>{outcome.verdict.kind}</div>
                <p>{outcome.verdict.summary}</p>
                <div className="metrics">
                  <Metric label="Before fault" value={pct(outcome.verdict.baselineSuccess)} />
                  <Metric label="During fault" value={pct(outcome.verdict.faultSuccess)} />
                  <Metric label="End of run" value={pct(outcome.verdict.recoverySuccess)} />
                  <Metric label="p99 latency" value={formatDuration(outcome.simulation.client.p99)} />
                  <Metric label="Peak amplification" value={`${outcome.verdict.peakAmplification.toFixed(1)}x`} />
                </div>
              </section>

              <section className="panel">
                <h2>Timeline</h2>
                <Chart
                  timeline={outcome.simulation.timeline}
                  duration={outcome.simulation.duration}
                  faults={outcome.topology.simulation.faults}
                  threshold={outcome.topology.policy.minRecovery}
                />
                <div className="legend">
                  <span><i className="k-success" />Success rate</span>
                  <span><i className="k-amp" />Retry amplification</span>
                  <span><i className="k-fault" />Fault</span>
                  <span><i className="k-min" />Recovery threshold</span>
                </div>
              </section>
            </>
          )}

          {fixes && (
            <section className="panel">
              <h2>Candidate fixes</h2>
              <p>
                {!isFailure(fixes.report.baseline.verdict)
                  ? 'This topology already recovers. The table shows how each change affects it.'
                  : fixes.report.best
                    ? `Least invasive fix: ${fixes.report.best.title}.`
                    : fixes.report.combined
                      ? 'No single change works, but this combination does.'
                      : 'No combination of up to three changes restores recovery.'}
              </p>
              <div className="scroll">
                <table>
                  <thead>
                    <tr><th>Change</th><th>Verdict</th><th>Overall success</th><th>p99</th><th /></tr>
                  </thead>
                  <tbody>
                    {(fixes.report.combined ? [fixes.report.combined, ...fixes.report.results] : fixes.report.results).map((r) => (
                      <tr key={r.id}>
                        <td>
                          <strong>{r.title}</strong>
                          <small>{r.change}</small>
                        </td>
                        <td className={r.verdict}>{r.verdict}</td>
                        <td>{pct(r.success)}</td>
                        <td>{formatDuration(r.p99)}</td>
                        <td><button className="small" onClick={() => apply(r.id)} disabled={!!busy}>Apply</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {sweepResult && (
            <section className="panel">
              <h2>Load sweep</h2>
              <p>
                {sweepResult.safeRps === null ? 'No load in this range recovers.' : `Recovers up to ${sweepResult.safeRps} req/s.`}{' '}
                {sweepResult.tippingRps === null ? 'No tipping point in this range.' : `Tips over at ${sweepResult.tippingRps} req/s.`}
              </p>
              <div className="scroll">
                <table>
                  <thead>
                    <tr><th>Load</th><th>End of run</th><th>p99</th><th>Amplification</th><th>Verdict</th></tr>
                  </thead>
                  <tbody>
                    {sweepResult.points.map((p) => (
                      <tr key={p.rps}>
                        <td>{p.rps} req/s</td>
                        <td>{pct(p.recoverySuccess)}</td>
                        <td>{formatDuration(p.p99)}</td>
                        <td>{p.amplification.toFixed(2)}x</td>
                        <td className={p.verdict}>{p.verdict}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {outcome && (
            <>
              <section className="panel">
                <h2>Services</h2>
                <div className="scroll">
                  <table>
                    <thead>
                      <tr><th>Service</th><th>Load</th><th>Attempts</th><th>Amplification</th><th>Timeouts</th><th>Rejected</th><th>Dropped</th></tr>
                    </thead>
                    <tbody>
                      {outcome.simulation.services.map((s, i) => (
                        <tr key={s.name}>
                          <td>{s.name}</td>
                          <td>{pct(outcome.analysis.services[i]?.utilization ?? 0)}</td>
                          <td>{s.attempts.toLocaleString()}</td>
                          <td>{s.amplification.toFixed(2)}x</td>
                          <td>{s.timedOut.toLocaleString()}</td>
                          <td>{s.rejected.toLocaleString()}</td>
                          <td>{s.shed.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel">
                <h2>Static findings ({findings.length})</h2>
                {findings.length === 0 ? (
                  <p>No findings.</p>
                ) : (
                  <ul className="findings">
                    {findings.map((f, i) => (
                      <li key={i} className={f.severity}>
                        <details open={i < 2}>
                          <summary><span className="tag">{f.severity}</span>{f.title}</summary>
                          <p>{f.detail}</p>
                          {f.fix && <p><b>Fix:</b> {f.fix}</p>}
                        </details>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </main>
      <footer>
        loadwake is MIT licensed. Results come from a model, so use them to compare designs and confirm with real load tests.
      </footer>
    </>
  );
}
