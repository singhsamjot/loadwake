import { isMap, isSeq, LineCounter, parseDocument } from 'yaml';
import type { Finding } from '../core/analyze.js';
import { isFailure, type Verdict } from '../core/verdict.js';

const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const prop = (s: string) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** Map a finding location such as `api.calls[0]` to a 1-based line in the source. */
export function locator(source: string): (where: string) => number {
  const lc = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lc });
  const line = (node: unknown) => {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return range ? lc.linePos(range[0]).line : 1;
  };
  return (where) => {
    if (where === 'client.call') return line(doc.getIn(['client', 'call'], true));
    const m = /^(.+)\.calls\[(\d+)\]$/.exec(where);
    const svc = doc.getIn(['services', m ? m[1]! : where], true);
    if (m && isMap(svc)) {
      const calls = svc.get('calls', true);
      if (isSeq(calls)) return line(calls.items[Number(m[2])]);
    }
    return line(svc);
  };
}

function annotate(level: string, file: string, line: number, title: string, msg: string) {
  return `::${level} file=${prop(file)},line=${line},title=${prop(title)}::${esc(msg)}`;
}

/** GitHub Actions workflow commands that annotate findings on the source file. */
export function findingAnnotations(findings: Finding[], file: string, source: string): string {
  const at = locator(source);
  return findings
    .map((f) => annotate(f.severity === 'info' ? 'notice' : f.severity, file, at(f.where[0] ?? ''), f.title, f.fix ? `${f.detail}\nFix: ${f.fix}` : f.detail))
    .join('\n');
}

export function verdictAnnotation(v: Verdict, file: string): string {
  const level = isFailure(v.kind) ? 'error' : v.kind === 'degraded' ? 'warning' : 'notice';
  return annotate(level, file, 1, `loadwake: ${v.kind}`, v.summary);
}
