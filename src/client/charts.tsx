import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type { StripMark } from '../shared/flight';
import { STRIP_WIDTH } from '../shared/flight';
import { share } from './format';

/** Color slots, in the order that keeps neighbors apart for color-blind readers. */
export const SLOTS = 5;
export type Slot = 1 | 2 | 3 | 4 | 5 | 'other' | 'wait' | 'stream' | 'idle' | 'a' | 'b' | 'bad';

export function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Round axis values from zero to at least `top`. */
export function ticks(top: number, steps = 3): number[] {
  if (top <= 0) return [0];
  const raw = top / steps;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find((n) => n * power >= raw * 0.999)! * power;
  const last = Math.ceil(top / step - 1e-9);
  return Array.from({ length: last + 1 }, (_, index) => index * step);
}

/** Every session's own outline. Taller means more context, red means failed. */
export function Strip({ marks }: { marks: StripMark[] }) {
  return (
    <svg
      className="strip"
      viewBox={`0 0 ${STRIP_WIDTH} 100`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {marks.map(([at, width, height, bad]) => (
        <rect
          key={at}
          x={at}
          width={Math.max(0.6, width - 0.4)}
          y={100 - height}
          height={height}
          data-failed={bad || undefined}
        />
      ))}
    </svg>
  );
}

export function Card({
  title,
  aside,
  children,
  className = '',
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const heading = useId();
  return (
    <section className={`card ${className}`} aria-labelledby={heading}>
      <header>
        <h2 id={heading}>{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}

/** One choice among a few, applied at once. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={key === value} onClick={() => onChange(key)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export type Share = { label: string; value: number; slot: Slot; note?: string };
/** One whole split into parts, with every part's amount and share written out. */
export function Shares({
  parts,
  format,
  children,
}: {
  parts: Share[];
  format: (value: number) => string;
  children?: ReactNode;
}) {
  const whole = parts.reduce((sum, part) => sum + part.value, 0);
  const seen = parts.filter((part) => part.value > 0);
  return (
    <div className="shares">
      <div className="shares-bar" aria-hidden="true">
        {seen.map((part) => (
          <i
            key={part.label}
            data-slot={part.slot}
            style={{ flexGrow: part.value / whole }}
            title={`${part.label}: ${format(part.value)}, ${share(part.value, whole)}`}
          />
        ))}
      </div>
      <dl>
        {seen.map((part) => (
          <div key={part.label}>
            <dt>
              <i data-slot={part.slot} />
              {part.label}
              {part.note && <small>{part.note}</small>}
            </dt>
            <dd>
              {format(part.value)}
              <small>{share(part.value, whole)}</small>
            </dd>
          </div>
        ))}
      </dl>
      {children}
    </div>
  );
}

/** Floats beside the pointer's column and stays inside the plot. */
export function Tip({ at, width, children }: { at: number; width: number; children: ReactNode }) {
  const right = at > width / 2;
  return (
    <div className="tip" style={right ? { right: width - at + 12 } : { left: at + 12 }}>
      {children}
    </div>
  );
}

export type Series = { label: string; slot: Slot; values: number[] };

const GUTTER = 60;
const AXIS = 24;

/** Two or more lines over a shared count, such as request numbers. */
export function Lines({
  series,
  format,
  tick,
  unit,
  height = 240,
}: {
  series: Series[];
  format: (value: number) => string;
  tick: (value: number) => string;
  /** What one step along the axis is. */
  unit: string;
  height?: number;
}) {
  const [ref, width] = useWidth();
  const [hovered, setHovered] = useState<number | null>(null);
  const length = Math.max(...series.map((item) => item.values.length));
  const scale = ticks(Math.max(0, ...series.flatMap((item) => item.values)));
  const top = scale.at(-1) || 1;
  const plot = height - AXIS;
  const left = GUTTER + 8;
  const inner = Math.max(1, width - left - 8);
  const x = (index: number) => left + (length < 2 ? 0 : (index / (length - 1)) * inner);
  const y = (value: number) => plot - (value / top) * (plot - 8);
  const marks = [...new Set(ticks(length, 5).map((n) => Math.max(1, Math.round(n))))].filter(
    (n) => n <= length,
  );
  return (
    <div
      className="plot"
      ref={ref}
      style={{ height }}
      onMouseLeave={() => setHovered(null)}
      onMouseMove={(event) => {
        const from = event.currentTarget.getBoundingClientRect().left + left;
        const index = Math.round(((event.clientX - from) / inner) * (length - 1));
        setHovered(Math.min(length - 1, Math.max(0, index)));
      }}
    >
      <svg width={width} height={height} aria-hidden="true">
        {scale.map((value) => (
          <g key={value}>
            <line className="grid" x1={GUTTER} x2={width} y1={y(value)} y2={y(value)} />
            <text x={GUTTER - 8} y={y(value) + 4} textAnchor="end">
              {tick(value)}
            </text>
          </g>
        ))}
        {marks.map((n) => (
          <text key={n} x={x(n - 1)} y={height - 4} textAnchor="middle">
            {n}
          </text>
        ))}
        {hovered !== null && (
          <line className="cross" x1={x(hovered)} x2={x(hovered)} y1={0} y2={plot} />
        )}
        {width > 0 &&
          series.map((item) => (
            <g key={item.slot} data-slot={item.slot}>
              <polyline
                points={item.values.map((value, index) => `${x(index)},${y(value)}`).join(' ')}
              />
              {item.values.length > 0 && (
                <circle cx={x(item.values.length - 1)} cy={y(item.values.at(-1)!)} r={4} />
              )}
              {hovered !== null && item.values[hovered] !== undefined && (
                <circle cx={x(hovered)} cy={y(item.values[hovered])} r={4} />
              )}
            </g>
          ))}
      </svg>
      {hovered !== null && (
        <Tip at={x(hovered)} width={width}>
          <span className="quiet">
            {unit} {hovered + 1}
          </span>
          <dl>
            {series.map((item) => (
              <div key={item.slot}>
                <dt>
                  <i data-slot={item.slot} />
                  {item.label}
                </dt>
                <dd>
                  {item.values[hovered] === undefined ? 'Finished' : format(item.values[hovered])}
                </dd>
              </div>
            ))}
          </dl>
        </Tip>
      )}
    </div>
  );
}
