import type { Bucket } from '../../src/core/simulate.js';
import type { Fault } from '../../src/core/model.js';

interface Props {
  timeline: Bucket[];
  duration: number;
  faults: Fault[];
}

/** Success rate and retry amplification over the run, with fault windows shaded. */
export function Chart({ timeline, duration, faults }: Props) {
  const w = 720;
  const h = 180;
  const pad = 4;
  const x = (t: number) => pad + (t / duration) * (w - pad * 2);
  const ySuccess = (v: number) => h - pad - v * (h - pad * 2);
  const maxAmp = Math.max(2, ...timeline.map((b) => b.amplification));
  const yAmp = (v: number) => h - pad - ((v - 1) / (maxAmp - 1)) * (h - pad * 2);

  const path = (pick: (b: Bucket) => number, scale: (v: number) => number) =>
    timeline.map((b, i) => `${i === 0 ? 'M' : 'L'}${x(b.t).toFixed(1)},${scale(pick(b)).toFixed(1)}`).join(' ');

  return (
    <svg className="chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label="Success rate and retry amplification over time">
      {faults.map((f, i) => (
        <rect key={i} x={x(f.start)} y={0} width={Math.max(1, x(f.start + f.duration) - x(f.start))} height={h} fill="#f85149" opacity={0.12} />
      ))}
      <line x1={pad} x2={w - pad} y1={ySuccess(0.95)} y2={ySuccess(0.95)} stroke="#3fb950" strokeDasharray="4 4" opacity={0.5} />
      <path d={path((b) => b.amplification, yAmp)} fill="none" stroke="#d29922" strokeWidth={1.5} />
      <path d={path((b) => b.success, ySuccess)} fill="none" stroke="#4cc2ff" strokeWidth={2} />
    </svg>
  );
}
