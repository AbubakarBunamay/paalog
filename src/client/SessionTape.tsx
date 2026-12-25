import { type ReactNode, useMemo, useState } from 'react';
import { failed, layoutFlight } from '../shared/flight';
import type { PricedRequest } from './api';
import { useWidth } from './charts';
import { bytes, count, when } from './format';

const GUTTER = 16;
const MIN_WIDTH = 3;
const HEIGHT = 96;

/** Where each request sits on the session's time axis, so other channels can line up with it. */
export function useTape(requests: PricedRequest[]) {
  const [ref, width] = useWidth();
  const plan = useMemo(() => layoutFlight(requests), [requests]);
  const spots = useMemo(() => {
    const inner = Math.max(0, width - GUTTER - MIN_WIDTH);
    const x = (ms: number) => GUTTER + (ms / plan.total) * inner;
    return new Map(
      plan.marks.map(({ request, start, end }) => {
        const left = x(start);
        return [request.sequence, { left, width: Math.max(MIN_WIDTH, x(end) - 1 - left) }] as const;
      }),
    );
  }, [plan, width]);
  return { ref, width, plan, spots };
}
export type Tape = ReturnType<typeof useTape>;

/** The top channel: how much context each request carried, with some of them picked out. */
export function ContextChannel({
  tape,
  lit,
  onPick,
  hint,
  children,
}: {
  tape: Tape;
  lit: ReadonlySet<number>;
  onPick: (sequence: number) => void;
  hint: string;
  /** Drawn over the bars, such as pins. */
  children?: ReactNode;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const { plan, spots, width, ref } = tape;
  const shown = plan.marks.find(({ request }) => request.sequence === hovered);
  return (
    <div className="channel context-channel">
      <div className="channel-label">
        <div className="channel-name">{shown ? `Request ${hovered}` : 'Largest context'}</div>
        <p className="reading">
          {plan.byTokens ? count(shown?.size ?? plan.peak) : bytes(shown?.size ?? plan.peak)}
        </p>
        <p className="quiet">{shown ? (shown.request.summary ?? 'No text recorded') : hint}</p>
      </div>
      <div ref={ref} className="plot" style={{ height: HEIGHT }}>
        <svg width={width} height={HEIGHT} aria-hidden="true" onMouseLeave={() => setHovered(null)}>
          <line className="grid" x1={GUTTER} x2={width} y1={HEIGHT - 1} y2={HEIGHT - 1} />
          {plan.marks.map(({ request, size }) => {
            const spot = spots.get(request.sequence)!;
            const tall = Math.max(2, (size / plan.peak) * (HEIGHT - 28));
            return (
              <g
                key={request.id}
                className="mark"
                data-lit={lit.has(request.sequence) || undefined}
                data-bad={failed(request) || undefined}
                data-sequence={request.sequence}
                onMouseEnter={() => setHovered(request.sequence)}
                onClick={() => onPick(request.sequence)}
              >
                <rect className="hit" x={spot.left} y={0} width={spot.width} height={HEIGHT} />
                <rect
                  className="bar"
                  x={spot.left}
                  y={HEIGHT - tall}
                  width={spot.width}
                  height={tall}
                />
              </g>
            );
          })}
          {children}
        </svg>
      </div>
    </div>
  );
}

export function TapeAxis({ requests }: { requests: PricedRequest[] }) {
  const last = requests.at(-1)!;
  return (
    <div className="flight-axis tape-axis">
      <span>{when(requests[0].startedAt)}</span>
      <span>{when(last.completedAt ?? last.startedAt)}</span>
    </div>
  );
}
