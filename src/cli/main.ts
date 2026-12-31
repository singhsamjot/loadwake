import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { findingAnnotations, verdictAnnotation } from './github.js';
import { ensemble } from '../core/ensemble.js';
import { analyze } from '../core/analyze.js';
import { ConfigError, LIMITS, formatDuration, parseTopology, serializeTopology } from '../core/parse.js';
import { renderImport, type Source } from '../core/import.js';
import { importTelemetry } from '../core/import-otlp.js';
import { IMPORT_LIMITS, ImportError } from '../core/otlp.js';
import { applyFix, remediate, type RemediationReport } from '../core/remediate.js';
import { simulate } from '../core/simulate.js';
import { sweep } from '../core/sweep.js';
import { isFailure, verdict, type VerdictKind } from '../core/verdict.js';
import type { Topology } from '../core/model.js';

const VERSION = '0.4.0';

const HELP = `loadwake ${VERSION} - find retry storms and metastable failures before they ship

Usage
  loadwake check <file>            Static analysis of timeouts, retries and capacity
  loadwake simulate <file>         Run the discrete-event simulation and report a verdict
  loadwake sweep <file>            Sweep client load to find the tipping point
  loadwake fix <file>              Simulate candidate fixes and rank them
  loadwake report <file>           Run everything and write a Markdown or JSON report
  loadwake fmt <file>              Normalize a topology file
  loadwake import <export>         Build a topology from OpenTelemetry traces or metrics (OTLP JSON)

Options
  --json                 Emit JSON instead of text
  --github               With check or simulate, emit GitHub Actions annotations
  --seed <n>             Override the simulation seed
  --runs <n>             With simulate, run n seeds and report how often it fails
  --max-failure <ratio>  With --runs, tolerated share of failing runs (default 0)
  --rps <n>              Override client requests per second
  --from <n> --to <n>    Load range for sweep
  --steps <n>            Number of sweep points (default 8)
  --entry <service>      With import, the service that receives client traffic
  --sampling <ratio>     With import, share of traces kept by sampling, such as 0.1
  --apply <file>         With fix, write the topology with the recommended fix applied
  --out <file>           Write output to a file
  --no-color             Disable ANSI colour
  -h, --help             Show this help
  -v, --version          Show the version

Use - as <file> or <export> to read from stdin.

Exit codes
  0  policy satisfied      1  policy violated      2  invalid input or usage
`;

interface Args {
  command: string;
  file: string | null;
  json: boolean;
  github: boolean;
  seed?: number;
  rps?: number;
  runs?: number;
  maxFailure?: number;
  from?: number;
  to?: number;
  steps?: number;
  out?: string;
  apply?: string;
  entry?: string;
  sampling?: number;
  color: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: '', file: null, json: false, github: false, color: process.stdout.isTTY === true && !process.env.NO_COLOR };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    const num = () => {
      const n = Number(value());
      if (!Number.isFinite(n)) throw new UsageError(`${a} needs a number`);
      return n;
    };
    switch (a) {
      case '--json': args.json = true; break;
      case '--github': args.github = true; break;
      case '--no-color': args.color = false; break;
      case '--seed': args.seed = num(); break;
      case '--runs': args.runs = num(); break;
      case '--max-failure': args.maxFailure = num(); break;
      case '--rps': args.rps = num(); break;
      case '--from': args.from = num(); break;
      case '--to': args.to = num(); break;
      case '--steps': args.steps = num(); break;
      case '--out': args.out = value(); break;
      case '--apply': args.apply = value(); break;
      case '--entry': args.entry = value(); break;
      case '--sampling': args.sampling = num(); break;
      case '-h': case '--help': args.command = 'help'; break;
      case '-v': case '--version': args.command = 'version'; break;
      default:
        if (a.startsWith('-') && a !== '-') throw new UsageError(`unknown option ${a}`);
        rest.push(a);
    }
  }
  if (!args.command) args.command = rest[0] ?? 'help';
  if (rest.length > 2) throw new UsageError(`unexpected argument ${rest[2]}`);
  args.file = rest[1] ?? null;
  if (args.seed !== undefined && (!Number.isInteger(args.seed) || args.seed < 0 || args.seed > 2 ** 32 - 1)) throw new UsageError('--seed must be a 32-bit unsigned integer');
  if (args.rps !== undefined && args.rps <= 0) throw new UsageError('--rps must be positive');
  if (args.steps !== undefined && (args.steps < 2 || args.steps > 40)) throw new UsageError('--steps must be between 2 and 40');
  if (args.runs !== undefined && (!Number.isInteger(args.runs) || args.runs < 1 || args.runs > 100)) throw new UsageError('--runs must be an integer between 1 and 100');
  if (args.maxFailure !== undefined && (args.maxFailure < 0 || args.maxFailure > 1)) throw new UsageError('--max-failure must be between 0 and 1');
  if (args.maxFailure !== undefined && args.runs === undefined) throw new UsageError('--max-failure requires --runs');
  if (args.runs !== undefined && args.command !== 'simulate') throw new UsageError('--runs is only supported by simulate');
  if (args.github && (!['check', 'simulate'].includes(args.command) || args.json || args.runs !== undefined)) throw new UsageError('--github works with check or a single simulate run, without --json');
  if ((args.entry !== undefined || args.sampling !== undefined) && args.command !== 'import') throw new UsageError('--entry and --sampling are only supported by import');
  if (args.sampling !== undefined && (args.sampling <= 0 || args.sampling > 1)) throw new UsageError('--sampling must be above 0 and at most 1');
  if (args.sampling !== undefined && args.rps !== undefined) throw new UsageError('use either --sampling or --rps, not both');
  if (args.out) args.color = false;
  return args;
}

const paint = (on: boolean) => ({
  red: (s: string) => (on ? `\u001b[31m${s}\u001b[0m` : s),
  yellow: (s: string) => (on ? `\u001b[33m${s}\u001b[0m` : s),
  green: (s: string) => (on ? `\u001b[32m${s}\u001b[0m` : s),
  dim: (s: string) => (on ? `\u001b[2m${s}\u001b[0m` : s),
  bold: (s: string) => (on ? `\u001b[1m${s}\u001b[0m` : s),
});

let source = '';

function read(args: Args, what: string, maxBytes: number): string {
  if (!args.file) throw new UsageError(`${args.command} needs a ${what}`);
  try {
    if (args.file !== '-' && statSync(args.file).size > maxBytes) throw new Error('file is too large');
    return args.file === '-' ? readFileSync(0, 'utf8') : readFileSync(args.file, 'utf8');
  } catch (e) {
    throw new UsageError(`cannot read ${args.file}: ${(e as Error).message}`);
  }
}

function load(args: Args): Topology {
  const text = read(args, 'topology file', LIMITS.inputBytes);
  source = text;
  const t = parseTopology(text);
  if (args.rps !== undefined) {
    if ((args.rps * t.simulation.duration) / 1000 > LIMITS.requests) throw new UsageError(`--rps would generate over ${LIMITS.requests} requests`);
    t.client.rps = args.rps;
  }
  if (args.seed !== undefined) t.simulation.seed = args.seed;
  return t;
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** Sparkline of a 0..1 series using block characters. */
function sparkline(values: number[]): string {
  const blocks = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  const cols = Math.min(60, values.length);
  let out = '';
  for (let i = 0; i < cols; i++) {
    const part = values.slice(Math.floor((i * values.length) / cols), Math.floor(((i + 1) * values.length) / cols));
    const v = part.reduce((a, b) => a + b, 0) / part.length;
    out += blocks[Math.min(7, Math.max(0, Math.round(v * 7)))];
  }
  return out;
}

function emit(args: Args, text: string): void {
  if (args.out) writeFileSync(args.out, text.endsWith('\n') ? text : `${text}\n`);
  else process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function policyFailed(t: Topology, severities: string[]): boolean {
  if (t.policy.failOn === 'never') return false;
  if (t.policy.failOn === 'warning') return severities.some((s) => s === 'error' || s === 'warning');
  return severities.includes('error');
}

const gate = (t: Topology, failed: boolean) => (failed && t.policy.failOn !== 'never' ? 1 : 0);
const gateVerdict = (t: Topology, k: VerdictKind) => gate(t, isFailure(k));

function recommendation(rep: RemediationReport): string {
  if (!isFailure(rep.baseline.verdict)) return 'No fix needed: the system already recovers.';
  if (rep.best) return `Recommended: ${rep.best.title}. ${rep.best.change}`;
  if (rep.combined) return `Recommended combination: ${rep.combined.title}. ${rep.combined.change}`;
  return 'No combination of up to three changes restores recovery. Revisit capacity or the design.';
}

export function main(argv: string[]): number {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const c = paint(args.color);

  try {
    switch (args.command) {
      case 'help':
        process.stdout.write(HELP);
        return 0;
      case 'version':
        process.stdout.write(`${VERSION}\n`);
        return 0;

      case 'fmt': {
        const t = load(args);
        emit(args, serializeTopology(t));
        return 0;
      }

      case 'import': {
        const r = importTelemetry(read(args, 'export file', IMPORT_LIMITS.inputBytes), {
          ...(args.entry !== undefined ? { entry: args.entry } : {}),
          ...(args.rps !== undefined ? { rps: args.rps } : {}),
          ...(args.sampling !== undefined ? { sampling: args.sampling } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
        });
        emit(args, args.json ? JSON.stringify(r, null, 2) : renderImport(r));
        // The summary goes to stderr so the topology can be piped into another command.
        const n = (s: Source) => r.fields.filter((f) => f.source === s).length;
        const from = r.stats.spans
          ? `${plural(r.stats.spans, 'span')} from ${plural(r.stats.traces, 'trace')}${r.stats.points ? ` and ${plural(r.stats.points, 'metric point')}` : ''}`
          : plural(r.stats.points ?? 0, 'metric point');
        const lines = [
          `imported ${from}: ${plural(Object.keys(r.topology.services).length, 'service')}, ${r.topology.client.rps} req/s into ${r.topology.client.call.to}`,
          `${n('measured')} values measured, ${n('inferred')} inferred, ${n('assumed')} assumed. Replace the values marked ASSUMED before trusting a verdict.`,
          ...r.warnings.map((w) => `note: ${w}`),
        ];
        process.stderr.write(`${lines.join('\n')}\n`);
        return 0;
      }

      case 'check': {
        const t = load(args);
        const a = analyze(t);
        if (args.github) {
          if (a.findings.length) emit(args, findingAnnotations(a.findings, args.file!, source));
        } else if (args.json) {
          emit(args, JSON.stringify(a, null, 2));
        } else {
          const lines = [c.bold(`${t.name}: static analysis`), ''];
          for (const s of a.services) {
            lines.push(`  ${s.name.padEnd(18)} ${s.rps.toFixed(1).padStart(8)} req/s  ${pct(s.utilization).padStart(7)} utilized  ${s.serviceTimeMs.toFixed(0).padStart(6)}ms service time`);
          }
          lines.push('', `  worst-case amplification ${a.amplification.toFixed(1)}x`, '');
          if (!a.findings.length) lines.push(c.green('  no findings'));
          for (const f of a.findings) {
            const tag = f.severity === 'error' ? c.red('error  ') : f.severity === 'warning' ? c.yellow('warning') : c.dim('info   ');
            lines.push(`  ${tag} ${f.title}`, c.dim(`          ${f.detail}`));
            if (f.fix) lines.push(c.dim(`          fix: ${f.fix}`));
          }
          emit(args, lines.join('\n'));
        }
        return policyFailed(t, a.findings.map((f) => f.severity)) ? 1 : 0;
      }

      case 'simulate': {
        const t = load(args);
        if (args.runs !== undefined) {
          if ((t.client.rps * t.simulation.duration * args.runs) / 1000 > LIMITS.requests * 10) {
            throw new UsageError(`--runs would generate over ${LIMITS.requests * 10} requests in total`);
          }
          const e = ensemble(t, args.runs);
          if (args.json) emit(args, JSON.stringify(e, null, 2));
          else {
            const [lo, hi] = e.failureInterval;
            emit(args, [
              c.bold(`${t.name}: ${e.runs.length} runs`),
              '',
              ...Object.entries(e.counts).filter(([, n]) => n > 0).map(([k, n]) => `  ${k.padEnd(12)} ${String(n).padStart(4)}`),
              '',
              `  failure rate ${pct(e.failureRate)} (95% interval ${pct(lo)} to ${pct(hi)})`,
              `  mean success ${pct(e.meanSuccess)}   mean after fault ${pct(e.meanRecovery)}`,
            ].join('\n'));
          }
          return gate(t, e.failureRate > (args.maxFailure ?? 0));
        }
        const r = simulate(t);
        const v = verdict(t, r);
        if (args.github) {
          emit(args, verdictAnnotation(v, args.file!));
        } else if (args.json) {
          emit(args, JSON.stringify({ verdict: v, simulation: r }, null, 2));
        } else {
          const tone = v.kind === 'healthy' ? c.green : v.kind === 'degraded' ? c.yellow : c.red;
          const lines = [
            c.bold(`${t.name}: simulation`),
            '',
            `  verdict        ${tone(v.kind)}`,
            `  ${v.summary}`,
            '',
            `  client success ${pct(r.client.success)}   p50 ${formatDuration(r.client.p50)}   p99 ${formatDuration(r.client.p99)}`,
            `  baseline ${pct(v.baselineSuccess)}   during fault ${pct(v.faultSuccess)}   after fault ${pct(v.recoverySuccess)}`,
            `  peak amplification ${v.peakAmplification.toFixed(2)}x`,
            '',
            `  success  ${sparkline(r.timeline.map((b) => b.success))}`,
            '',
          ];
          for (const s of r.services) {
            lines.push(`  ${s.name.padEnd(18)} ${String(s.attempts).padStart(8)} attempts  ${s.amplification.toFixed(2)}x  ${String(s.timedOut).padStart(6)} timeouts  ${String(s.rejected).padStart(6)} rejected  ${String(s.shed).padStart(6)} shed`);
          }
          if (r.truncated) lines.push('', c.yellow('  run truncated at the request cap'));
          emit(args, lines.join('\n'));
        }
        return gateVerdict(t, v.kind);
      }

      case 'sweep': {
        const t = load(args);
        const s = sweep(t, {
          ...(args.from !== undefined ? { from: args.from } : {}),
          ...(args.to !== undefined ? { to: args.to } : {}),
          ...(args.steps !== undefined ? { steps: args.steps } : {}),
        });
        if (args.json) {
          emit(args, JSON.stringify(s, null, 2));
        } else {
          const lines = [c.bold(`${t.name}: load sweep`), ''];
          for (const p of s.points) {
            const tone = p.verdict === 'healthy' ? c.green : p.verdict === 'degraded' ? c.yellow : c.red;
            lines.push(`  ${p.rps.toFixed(1).padStart(8)} req/s  ${pct(p.recoverySuccess).padStart(7)} recovered  p99 ${formatDuration(p.p99).padStart(8)}  ${p.amplification.toFixed(2)}x  ${tone(p.verdict)}`);
          }
          lines.push(
            '',
            s.safeRps === null ? '  no load in this range recovers' : `  recovers up to ${s.safeRps} req/s`,
            s.tippingRps === null ? '  no tipping point in this range' : `  tips over at ${s.tippingRps} req/s`,
          );
          emit(args, lines.join('\n'));
        }
        return gate(t, s.tippingRps !== null && s.tippingRps <= t.client.rps);
      }

      case 'fix': {
        const t = load(args);
        const rep = remediate(t);
        const chosen = rep.best ?? rep.combined;
        if (args.apply && chosen) writeFileSync(args.apply, serializeTopology(applyFix(t, chosen.id)));
        if (args.json) {
          emit(args, JSON.stringify(rep, null, 2));
        } else {
          const lines = [c.bold(`${t.name}: remediation search`), '', `  baseline ${rep.baseline.verdict} (${pct(rep.baseline.recoverySuccess)} after the fault)`, ''];
          for (const r of rep.results) {
            const tone = r.fixes ? c.green : c.red;
            lines.push(`  ${tone(r.fixes ? 'pass' : 'fail')} ${r.title.padEnd(22)} ${r.verdict.padEnd(11)} ${pct(r.recoverySuccess).padStart(7)} recovered  p99 ${formatDuration(r.p99)}`);
            lines.push(c.dim(`       ${r.change}`));
          }
          lines.push('', `  ${recommendation(rep)}`);
          if (args.apply && chosen) lines.push(`  wrote ${args.apply}`);
          emit(args, lines.join('\n'));
        }
        return gateVerdict(t, rep.baseline.verdict);
      }

      case 'report': {
        const t = load(args);
        const a = analyze(t);
        const r = simulate(t);
        const v = verdict(t, r);
        const s = sweep(t, { steps: 6 });
        const fix = remediate(t);
        if (args.json) {
          emit(args, JSON.stringify({ analysis: a, simulation: r, verdict: v, sweep: s, remediation: fix }, null, 2));
        } else {
          const md = [
            `# ${t.name}`,
            '',
            t.description ? `${t.description}\n` : '',
            `**Verdict: ${v.kind}.** ${v.summary}`,
            '',
            '## Simulation',
            '',
            '| Metric | Value |',
            '| --- | --- |',
            `| Client success | ${pct(r.client.success)} |`,
            `| Baseline success | ${pct(v.baselineSuccess)} |`,
            `| Success during fault | ${pct(v.faultSuccess)} |`,
            `| Success after fault | ${pct(v.recoverySuccess)} |`,
            `| p99 latency | ${formatDuration(r.client.p99)} |`,
            `| Peak amplification | ${v.peakAmplification.toFixed(2)}x |`,
            '',
            '## Load sweep',
            '',
            `Safe up to ${s.safeRps ?? 'below the swept range'} req/s; tips over at ${s.tippingRps ?? 'no swept point'} req/s.`,
            '',
            '| Load | Recovered | p99 | Amplification | Verdict |',
            '| --- | --- | --- | --- | --- |',
            ...s.points.map((p) => `| ${p.rps} req/s | ${pct(p.recoverySuccess)} | ${formatDuration(p.p99)} | ${p.amplification.toFixed(2)}x | ${p.verdict} |`),
            '',
            '## Findings',
            '',
            ...(a.findings.length ? a.findings.map((f) => `- **${f.severity}** ${f.title}. ${f.detail}${f.fix ? ` _Fix: ${f.fix}_` : ''}`) : ['- No findings.']),
            '',
            '## Remediation',
            '',
            '| Change | Verdict | Recovered | Recovers |',
            '| --- | --- | --- | --- |',
            ...fix.results.map((x) => `| ${x.title} | ${x.verdict} | ${pct(x.recoverySuccess)} | ${x.fixes ? 'yes' : 'no'} |`),
            '',
            recommendation(fix),
            '',
          ];
          emit(args, md.join('\n'));
        }
        return gateVerdict(t, v.kind);
      }

      default:
        process.stderr.write(`unknown command ${args.command}\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof ConfigError || e instanceof ImportError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n\n${HELP}`);
      return 2;
    }
    process.stderr.write(`loadwake failed: ${(e as Error).message}\n`);
    return 2;
  }
}
