import { useMemo, useState } from 'react';
import { failed, layoutFlight } from '../shared/flight';
import { tokenParts } from '../shared/insights';
import type { PricedRequest, ToolCall } from './api';
import { ticks, useWidth } from './charts';
import { bytes, count, countTick, duration, money, plural, when } from './format';

const MIN_WIDTH = 3;
const GUTTER = 56;
const LANE = 10;
const LANE_GAP = 14;

/**
 * The session as a flight recording: channels stacked over one time axis. Context size on top,
 * colored by what the cache did, then what the time was spent on, then tool calls.
 */
export function Flight({
  requests,
  tools,
  selected,
  onSelect,
  compact = false,
}: {
  requests: PricedRequest[];
  tools: ToolCall[];
  selected: number | null;
  onSelect: (sequence: number) => void;
  compact?: boolean;
}) {
  const [ref, width] = useWidth();
  const [hovered, setHovered] = useState<number | null>(null);
  const plan = useMemo(() => layoutFlight(requests), [requests]);
  const calls = useMemo(() => {
    const byRequest = new Map<string, { count: number; errors: number }>();
    for (const call of tools) {
      const id = call.requestId ?? call.resultRequestId;
      if (!id) continue;
      const sum = byRequest.get(id) ?? { count: 0, errors: 0 };
      sum.count += 1;
      sum.errors += call.isError ? 1 : 0;
      byRequest.set(id, sum);
    }
    return byRequest;
  }, [tools]);

  const amount = plan.byTokens ? count : bytes;
  const context = compact ? 64 : 192;
  const timing = context + LANE_GAP;
  const toolLane = timing + LANE + LANE_GAP;
  const height = (calls.size ? toolLane : timing) + LANE + 2;
  // Kilobytes are 1,024 bytes, so round values need counting in them.
  const step = plan.byTokens || plan.peak < 1024 ? 1 : 1024;
  const scale = ticks(plan.peak / step, compact ? 1 : 3).map((value) => value * step);
  const top = scale.at(-1) || 1;
  const inner = Math.max(0, width - GUTTER - MIN_WIDTH);
  const x = (time: number) => GUTTER + (time / plan.total) * inner;
  // Room above the tallest bar for the idle labels.
  const head = compact ? 8 : 24;
  const y = (value: number) => context - (value / top) * (context - head);
  const shown = requests.find((request) => request.sequence === (hovered ?? selected));
  const shownCalls = shown && calls.get(shown.id);
  const cached = requests.some((request) => request.usage?.cacheRead || request.usage?.cacheWrite);
  const badKinds = new Set(
    requests
      .filter(failed)
      .map(({ lifecycle }) => (lifecycle === 'interrupted' ? 'Interrupted' : 'Failed')),
  );
  const last = requests.at(-1);

  return (
    <figure className="flight" data-compact={compact || undefined}>
      <figcaption>
        <span className="readout">
          {shown ? (
            <>
              <b>#{shown.sequence}</b>{' '}
              {[
                plan.byTokens
                  ? `${count(shown.usage?.input)} tokens in`
                  : `${bytes(shown.requestBytes)} sent`,
                duration(shown.durationMs),
                shown.costMicros !== null && money(shown.costMicros),
                shownCalls && plural(shownCalls.count, 'tool call'),
              ]
                .filter(Boolean)
                .join(', ')}
              {shown.summary && <span className="quiet"> {shown.summary}</span>}
            </>
          ) : (
            <span className="quiet">
              Each bar is a request. Taller means more context. Pick one to read it
            </span>
          )}
        </span>
        <span className="legend">
          {cached && (
            <>
              <i data-slot={2} /> Cache reads <i data-slot={3} /> Cache writes
            </>
          )}
          {plan.byTokens && (
            <>
              <i data-slot={1} /> Uncached input
            </>
          )}
          <i data-slot="wait" /> Waiting <i data-slot="stream" /> Responding
          {badKinds.size > 0 && (
            <>
              <i data-slot="bad" /> {[...badKinds].join(' or ')}
            </>
          )}
        </span>
      </figcaption>
      <div ref={ref} className="flight-plot" style={{ height }}>
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Timeline of ${plural(requests.length, 'request')}. Bar height is context size, up to ${amount(plan.peak)}${plan.byTokens ? ' tokens' : ''}. The Requests tab lists the same requests`}
          onMouseLeave={() => setHovered(null)}
        >
          {scale.map((value) => (
            <g key={value}>
              <line className="grid" x1={GUTTER} x2={width} y1={y(value)} y2={y(value)} />
              <text x={GUTTER - 8} y={y(value) + 4} textAnchor="end">
                {plan.byTokens ? countTick(value) : bytes(value).replace('.0 ', ' ')}
              </text>
            </g>
          ))}
          <text x={GUTTER - 8} y={timing + 9} textAnchor="end">
            Time
          </text>
          {calls.size > 0 && (
            <text x={GUTTER - 8} y={toolLane + 9} textAnchor="end">
              Tools
            </text>
          )}
          {width > 0 &&
            plan.marks.map(({ request, start, end, first, size }) => {
              const left = x(start);
              const right = Math.max(left + MIN_WIDTH, x(end) - 1);
              const split = Math.min(right, Math.max(left, x(first)));
              const bad = failed(request);
              const parts = tokenParts([request.usage]);
              const called = calls.get(request.id);
              let base = context;
              const stack =
                bad || !plan.byTokens || !size
                  ? [[bad ? 'bad' : 'other', size] as const]
                  : ([
                      [2, parts.cacheRead],
                      [3, parts.cacheWrite],
                      [1, parts.fresh],
                    ] as const);
              return (
                <g
                  key={request.id}
                  className="mark"
                  data-sequence={request.sequence}
                  data-selected={request.sequence === selected || undefined}
                  onMouseEnter={() => setHovered(request.sequence)}
                  onClick={() => onSelect(request.sequence)}
                >
                  <rect className="hit" x={left} y={0} width={right - left} height={height} />
                  {stack.map(([slot, value]) => {
                    if (!value && slot !== 'bad' && slot !== 'other') return null;
                    const tall = Math.max(slot === 'bad' ? 6 : 1, context - y(value));
                    base -= tall;
                    return (
                      <g key={slot} data-slot={slot}>
                        <rect
                          className="wash"
                          x={left}
                          y={base}
                          width={right - left}
                          height={tall}
                        />
                        <rect x={left} y={base} width={right - left} height={Math.min(2, tall)} />
                      </g>
                    );
                  })}
                  <rect
                    data-slot={bad ? 'bad' : 'wait'}
                    x={left}
                    y={timing}
                    width={split - left}
                    height={LANE}
                  />
                  <rect
                    data-slot={bad ? 'bad' : 'stream'}
                    x={split}
                    y={timing}
                    width={right - split}
                    height={LANE}
                  />
                  {called && (
                    <circle
                      data-slot={called.errors ? 'bad' : 'stream'}
                      cx={right - 1}
                      cy={toolLane + LANE / 2}
                      r={Math.min(5, 2.5 + called.count / 2)}
                    />
                  )}
                </g>
              );
            })}
          {plan.breaks.map((gap) => (
            <g key={gap.at}>
              <line
                className="gap"
                x1={x(gap.at)}
                x2={x(gap.at)}
                y1={compact ? 0 : 16}
                y2={context}
              />
              {!compact && plan.breaks.length <= 6 && (
                <text x={x(gap.at)} y={10} textAnchor="middle">
                  {duration(gap.ms)} idle
                </text>
              )}
            </g>
          ))}
        </svg>
      </div>
      {!compact && last && (
        <div className="flight-axis">
          <span>{when(requests[0].startedAt)}</span>
          <span>
            {plan.breaks.length > 0 && 'Idle time shortened. '}
            {when(last.completedAt ?? last.startedAt)}
          </span>
        </div>
      )}
    </figure>
  );
}
