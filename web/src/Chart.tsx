import type { Fault } from '../../src/core/model.js';
import type { Bucket } from '../../src/core/simulate.js';

interface Props {
  timeline: Bucket[];
  duration: number;
  faults: Fault[];
  threshold: number;
}

const W = 760;
const H = 240;
const L = 44;
const R = 44;
const T = 12;
const B = 28;

/** Success rate and retry amplification over the run, with fault windows shaded. */
export function Chart({ timeline, duration, faults, threshold }: Props) {
  const plotW = W - L - R;
  const plotH = H - T - B;
  const x = (t: number) => L + (t / duration) * plotW;
  const y = (v: number) => T + (1 - v) * plotH;
  const maxAmp = Math.max(2, Math.ceil(Math.max(...timeline.map((b) => b.amplification))));
  const amp = (v: number) => (v - 1) / (maxAmp - 1);
  const path = (pick: (b: Bucket) => number) =>
    timeline.map((b, i) => `${i ? 'L' : 'M'}${x(b.t).toFixed(1)},${y(pick(b)).toFixed(1)}`).join('');
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Success rate and retry amplification over time">
      {faults.map((f, i) => (
        <rect key={i} x={x(f.start)} y={T} width={Math.max(1, x(f.start + f.duration) - x(f.start))} height={plotH} fill="#f85149" opacity={0.16} />
      ))}
      {ticks.map((v) => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#223040" />
          <text x={L - 8} y={y(v) + 4} textAnchor="end">{v * 100}%</text>
          <text x={W - R + 8} y={y(v) + 4}>{+(1 + v * (maxAmp - 1)).toFixed(1)}x</text>
          <text x={x(v * duration)} y={H - 8} textAnchor="middle">{Math.round((v * duration) / 1000)}s</text>
        </g>
      ))}
      <line x1={L} x2={W - R} y1={y(threshold)} y2={y(threshold)} stroke="#3fb950" strokeDasharray="5 5" opacity={0.7} />
      <path d={path((b) => amp(b.amplification))} fill="none" stroke="#e3a33a" strokeWidth={1.75} strokeLinejoin="round" />
      <path d={path((b) => b.success)} fill="none" stroke="#4cc2ff" strokeWidth={2.25} strokeLinejoin="round" />
    </svg>
  );
}
