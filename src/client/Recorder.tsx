import { type ReactNode, useRef, useState } from 'react';
import { type Series, ticks, useWidth } from './charts';

const GUTTER = 56;

/** The punched edge of recorder tape. */
export const Sprockets = () => <div className="sprockets" aria-hidden="true" />;

export type Channel = {
  label: ReactNode;
  /** The reading for the whole period, and for one column while the cursor is on it. */
  reading: (at: number | null) => ReactNode;
  note?: (at: number | null) => ReactNode;
  height: number;
  tick: (value: number) => string;
  /** Fixed top of the scale, such as 1 for a share. */
  top?: number;
} & (
  | { kind: 'columns'; series: Series[] }
  /** Null where nothing was measured, which leaves a gap instead of a zero. */
  | { kind: 'trace'; values: Array<number | null>; fill?: boolean }
);

/**
 * Several measures over one time axis, the way a flight recorder keeps them. One cursor reads every
 * channel at the same moment, by pointer or arrow keys.
 */
export function Recorder({
  channels,
  labels,
  titles,
  strong,
  onOpen,
}: {
  channels: Channel[];
  /** Axis text for each column. Not all of them fit, so some are skipped. */
  labels: string[];
  titles: string[];
  /** Columns that start something, such as a week, and get a stronger rule. */
  strong: boolean[];
  onOpen: (index: number) => void;
}) {
  const [ref, width] = useWidth();
  const [cursor, setCursor] = useState<number | null>(null);
  const touched = useRef(false);
  const length = labels.length;
  const at = cursor !== null && cursor < length ? cursor : null;
  const inner = Math.max(0, width - GUTTER);
  const band = inner / Math.max(1, length);
  const every = Math.max(1, Math.ceil(64 / Math.max(band, 1)));
  const place = (event: React.PointerEvent) => {
    const from = ref.current!.getBoundingClientRect().left + GUTTER;
    const index = Math.floor((event.clientX - from) / band);
    setCursor(index >= 0 && index < length ? index : null);
  };
  return (
    <div className="recorder">
      {channels.map((channel, index) => (
        <div className="channel" key={index}>
          <div className="channel-label">
            <div className="channel-name">{channel.label}</div>
            <p className={index === 0 ? 'hero' : 'reading'}>{channel.reading(at)}</p>
            {channel.note && <p className="quiet">{channel.note(at)}</p>}
          </div>
          <div className="plot" style={{ height: channel.height }}>
            {width > 0 && (
              <Plot channel={channel} width={width} band={band} at={at} strong={strong} />
            )}
          </div>
        </div>
      ))}
      <div className="channel recorder-axis">
        <span className="channel-label quiet">
          {at === null ? 'Point at the tape to read it' : titles[at]}
        </span>
        <div ref={ref} className="plot">
          <svg width={width} height={20} aria-hidden="true">
            {labels.map((label, index) =>
              index % every === 0 && band * index + 48 < inner + band ? (
                <text
                  key={index}
                  x={GUTTER + band * (index + 0.5)}
                  y={14}
                  textAnchor="middle"
                  data-dim={at !== null || undefined}
                >
                  {label}
                </text>
              ) : null,
            )}
          </svg>
          {at !== null && (
            <span
              className="flag"
              style={{ left: Math.min(width - 44, Math.max(44, GUTTER + band * (at + 0.5))) }}
            >
              {labels[at]}
            </span>
          )}
        </div>
      </div>
      <div
        className="recorder-cursor"
        role="slider"
        tabIndex={0}
        aria-label="Moment on the tape. Enter opens its sessions"
        aria-valuemin={1}
        aria-valuemax={length}
        aria-valuenow={(at ?? length - 1) + 1}
        aria-valuetext={titles[at ?? length - 1]}
        onPointerDown={(event) => {
          touched.current = event.pointerType === 'touch';
          place(event);
        }}
        onPointerMove={place}
        onPointerLeave={(event) => event.pointerType !== 'touch' && setCursor(null)}
        onBlur={() => setCursor(null)}
        // A tap reads the column. Opening it as well would leave no way to only look.
        onClick={() => at !== null && !touched.current && onOpen(at)}
        onKeyDown={(event) => {
          const from = at ?? length;
          const to = {
            ArrowLeft: from - 1,
            ArrowRight: at === null ? length - 1 : from + 1,
            Home: 0,
            End: length - 1,
          }[event.key];
          if (to !== undefined) {
            event.preventDefault();
            setCursor(Math.min(length - 1, Math.max(0, to)));
          } else if (event.key === 'Enter' && at !== null) onOpen(at);
          else if (event.key === 'Escape') setCursor(null);
        }}
      />
    </div>
  );
}

function Plot({
  channel,
  width,
  band,
  at,
  strong,
}: {
  channel: Channel;
  width: number;
  band: number;
  at: number | null;
  strong: boolean[];
}) {
  const { height } = channel;
  const values =
    channel.kind === 'trace'
      ? channel.values.map((value) => value ?? 0)
      : strong.map((_, index) => channel.series.reduce((sum, item) => sum + item.values[index], 0));
  const small = height < 100;
  const scale = channel.top
    ? [0, channel.top]
    : ticks(Math.max(0, ...values), small ? 1 : 3).slice(0, small ? 2 : undefined);
  // One step may not reach the tallest value, and nothing may leave its channel.
  const top = Math.max(scale.at(-1) || 1, ...values);
  // The lowest label needs room under its line.
  const floor = height - (small ? 1 : 8);
  const y = (value: number) => floor - (value / top) * (floor - 12);
  const x = (index: number) => GUTTER + band * index;
  const bar = Math.max(1, Math.min(26, band * 0.72));
  return (
    <svg width={width} height={height} aria-hidden="true">
      {strong.map((bold, index) => (
        <line
          key={index}
          className="rule"
          data-strong={bold || undefined}
          x1={x(index)}
          x2={x(index)}
          y1={0}
          y2={height}
        />
      ))}
      {scale.map((value) => (
        <g key={value}>
          <line className="grid" x1={GUTTER} x2={width} y1={y(value)} y2={y(value)} />
          {(value > 0 || !small) && (
            <text x={GUTTER - 8} y={y(value) + 4} textAnchor="end">
              {channel.tick(value)}
            </text>
          )}
        </g>
      ))}
      {at !== null && <rect className="band" x={x(at)} y={0} width={band} height={height} />}
      {channel.kind === 'columns' ? (
        strong.map((_, index) => {
          let base = floor;
          return channel.series.map((item) => {
            if (!item.values[index]) return null;
            const size = Math.max(1, floor - y(item.values[index]));
            base -= size;
            // The gap between parts comes off the lower one, so totals stay true.
            const drawn = Math.max(0.5, size - (size < 4 ? 0 : 2));
            return (
              <path
                key={`${index}-${item.label}`}
                data-slot={item.slot}
                data-dim={(at !== null && at !== index) || undefined}
                d={`M${x(index) + (band - bar) / 2} ${base + size - drawn}h${bar}v${drawn}h${-bar}z`}
              />
            );
          });
        })
      ) : (
        <Trace values={channel.values} fill={channel.fill} x={x} y={y} floor={floor} at={at} />
      )}
    </svg>
  );
}

/** A pen trace: level across each column, moving where the next one starts. */
function Trace({
  values,
  fill,
  x,
  y,
  floor,
  at,
}: {
  values: Array<number | null>;
  fill?: boolean;
  x: (index: number) => number;
  y: (value: number) => number;
  floor: number;
  at: number | null;
}) {
  let line = '';
  let area = '';
  values.forEach((value, index) => {
    if (value === null) return;
    const joined = index > 0 && values[index - 1] !== null;
    line += `${joined ? 'V' : `M${x(index)} `}${y(value)}H${x(index + 1)}`;
    area += `M${x(index)} ${floor}V${y(value)}H${x(index + 1)}V${floor}Z`;
  });
  const read = at === null ? null : values[at];
  return (
    <g className="trace">
      {fill && <path className="wash" d={area} />}
      <path className="pen" d={line} />
      {at !== null && read !== null && <circle cx={(x(at) + x(at + 1)) / 2} cy={y(read)} r={4} />}
    </g>
  );
}
