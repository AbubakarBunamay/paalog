import { useState } from 'react';
import { RANGES, type Range, RULES, bySeverity } from '../../shared/insights';
import type { Overview, SessionList, Status } from '../api';
import { Card, Segmented, type Series, Shares, type Slot, SLOTS, Strip } from '../charts';
import {
  bytes,
  count,
  duration,
  money,
  countTick,
  times,
  moneyTick,
  NONE,
  plural,
  share,
  titleOf,
  when,
} from '../format';
import { go, useApi, useHeld, useTitle } from '../hooks';
import { type Channel, Recorder, Sprockets } from '../Recorder';
import { costShares } from '../shares';
import { ChannelPreview, Empty, FirstRun } from '../Blank';
import { Problem, State } from '../ui';

const RANGE_LABELS: Record<Range, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
  all: 'All time',
};
type Metric = 'cost' | 'tokens' | 'requests';
const METRICS = [
  ['cost', 'Cost'],
  ['tokens', 'Tokens'],
  ['requests', 'Requests'],
] as const;

/** Survives a visit to another page. */
const last: { range: Range | null; metric: Metric } = { range: null, metric: 'cost' };

/** The shortest period that shows everything in the last 30 days, so a first day fills the tape. */
function fitting({ buckets }: Overview): Range {
  const first = buckets.findIndex((bucket) => bucket.sessions > 0);
  const days = first < 0 ? Infinity : buckets.length - first;
  return days <= 1 ? '24h' : days <= 7 ? '7d' : '30d';
}

export function OverviewPage({ status }: { status: Status }) {
  useTitle('Overview');
  const [picked, setRange] = useState(last.range);
  // Until someone picks a period, the last 30 days decide which one to open on.
  const month = useApi<Overview>(picked ? null : '/overview?range=30d', 'all');
  const range = picked ?? (month.data ? fitting(month.data) : '30d');
  const other = useApi<Overview>(
    range === '30d' && !picked ? null : `/overview?range=${range}`,
    'all',
  );
  const { data, error, reload } = range === '30d' && !picked ? month : other;
  const shown = useHeld(data);

  return (
    <div className="page overview" data-loading={(!data && !error) || undefined}>
      <header className="page-head">
        <div>
          <h1>Overview</h1>
          <p className="quiet">
            {status.mode === 'demo'
              ? 'Made-up sessions, so you can look around before recording your own'
              : 'What your recorded sessions cost, how fast they were and what went wrong'}
          </p>
        </div>
        {shown?.recorded && (
          <Segmented
            label="Period"
            options={RANGES.map((key) => [key, RANGE_LABELS[key]] as const)}
            value={range}
            onChange={(next) => setRange((last.range = next))}
          />
        )}
      </header>
      {error && <Problem error={error} retry={reload} />}
      {shown &&
        (shown.totals.requests ? (
          <Dashboard data={shown} />
        ) : shown.recorded ? (
          <Empty title="Nothing recorded in this period" art="earlier">
            <p>Your recordings are from before it. Choose a longer period, or see all of them</p>
            <button type="button" className="button" onClick={() => setRange((last.range = 'all'))}>
              Show all time
            </button>
          </Empty>
        ) : (
          <FirstRun status={status}>
            <ChannelPreview />
          </FirstRun>
        ))}
    </div>
  );
}

function Dashboard({ data }: { data: Overview }) {
  const { totals } = data;
  return (
    <>
      <Activity data={data} />
      <Models data={data} />
      <div className="columns even">
        <Attention data={data} />
        <div className="stack">
          <Card title="What the cost paid for">
            {totals.priced ? (
              <Shares parts={costShares(totals.cost)} format={money}>
                <p className="card-note">
                  {totals.cost.saved > 0
                    ? `Without caching, this would have cost about ${money(totals.costMicros + totals.cost.saved)}`
                    : 'No savings from caching in this period'}
                </p>
              </Shares>
            ) : (
              <p className="quiet">No request had both token counts and a known price</p>
            )}
          </Card>
          <Tools data={data} />
        </div>
      </div>
      <SessionsCard />
    </>
  );
}

/** "12% more than the 30 days before", or nothing when there is nothing to compare with. */
function compared(
  before: number | null | undefined,
  now: number | null,
  than: string,
  more = 'more',
  less = 'fewer',
): string | undefined {
  if (!before || now === null) return undefined;
  const percent = Math.round(Math.abs(now / before - 1) * 100);
  if (!percent) return `Same as ${than.replace('than ', '')}`;
  if (now / before >= 2) return `${times(now / before)} ${than.replace('than ', '')}`;
  return `${percent}% ${now > before ? more : less} ${than}`;
}

/** The sessions behind a number, limited to the same period so the counts agree. */
const listLink = (data: Overview, filter: Record<string, string>) =>
  `#/sessions?${new URLSearchParams({ ...filter, ...(data.from ? { since: data.from } : {}) })}`;

const nameOf = (model: string | null) => model ?? 'Model not named';
const slotOf = (known: string[], model: string | null): Slot => {
  const index = model === null ? -1 : known.indexOf(model);
  return index >= 0 && index < SLOTS ? ((index + 1) as Slot) : 'other';
};

function Activity({ data }: { data: Overview }) {
  const [metric, setMetric] = useState(last.metric);
  const { totals, previous, known } = data;
  const format = metric === 'cost' ? money : count;
  const pick = (cell: Overview['buckets'][number]['models'][number]) =>
    metric === 'cost' ? cell.costMicros : cell[metric];
  const total = (sum: Overview['totals']) =>
    metric === 'cost'
      ? sum.costMicros
      : metric === 'requests'
        ? sum.requests
        : sum.tokens.fresh + sum.tokens.cacheRead + sum.tokens.cacheWrite + sum.tokens.output;

  // Colored models first and in slot order, everything past the last slot together.
  const order = data.models
    .map((stat, index) => ({ index, name: nameOf(stat.model), slot: slotOf(known, stat.model) }))
    .sort(
      (a, b) =>
        (a.slot === 'other' ? 9 : Number(a.slot)) - (b.slot === 'other' ? 9 : Number(b.slot)),
    );
  const others = order.filter((item) => item.slot === 'other');
  const line = (indexes: number[]) =>
    data.buckets.map((bucket) => indexes.reduce((sum, at) => sum + pick(bucket.models[at]), 0));
  const series: Series[] = [
    ...order
      .filter((item) => item.slot !== 'other')
      .map((item) => ({ label: item.name, slot: item.slot, values: line([item.index]) })),
    ...(others.length
      ? [
          {
            label: others.length === 1 ? others[0].name : `${others.length} other models`,
            slot: 'other' as const,
            values: line(others.map((item) => item.index)),
          },
        ]
      : []),
  ].filter((item) => item.values.some(Boolean));

  const dates = data.buckets.map((bucket) => new Date(bucket.at));
  const day = (date: Date) => date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  const hour = (date: Date) => date.toLocaleTimeString([], { hour: 'numeric' });
  const titles = dates.map((date) =>
    data.unit === 'hour'
      ? `${day(date)}, ${hour(date)}`
      : data.unit === 'week'
        ? `Week of ${day(date)}`
        : date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }),
  );
  const input = totals.tokens.fresh + totals.tokens.cacheRead + totals.tokens.cacheWrite;
  const unpriced = totals.requests - totals.priced;
  const before = `than the ${RANGE_LABELS[data.range]} before`;
  const failures = data.buckets.map((bucket) =>
    bucket.models.reduce((sum, cell) => sum + cell.failed, 0),
  );
  const requestsAt = (at: number) =>
    data.buckets[at].models.reduce((sum, cell) => sum + cell.requests, 0);
  const columnTotal = (at: number) => series.reduce((sum, item) => sum + item.values[at], 0);
  const unknownCost = (at: number) =>
    requestsAt(at) > 0 && data.buckets[at].models.every((cell) => !cell.priced);
  const measured = { cost: 'Estimated cost', tokens: 'Tokens, in and out', requests: 'Requests' }[
    metric
  ];
  const channels: Channel[] = [
    {
      kind: 'columns',
      series,
      height: 224,
      tick: metric === 'cost' ? moneyTick : countTick,
      label: (
        <Segmented
          label="Measure"
          options={METRICS}
          value={metric}
          onChange={(next) => setMetric((last.metric = next))}
        />
      ),
      reading: (at) =>
        at !== null
          ? metric === 'cost' && unknownCost(at)
            ? NONE
            : format(columnTotal(at))
          : metric === 'cost' && !totals.priced
            ? NONE
            : format(total(totals)),
      note: (at) =>
        at !== null
          ? measured
          : [
              [
                measured,
                previous && compared(total(previous), total(totals), before, 'more', 'less'),
              ]
                .filter(Boolean)
                .join(', '),
              metric === 'cost' &&
                unpriced > 0 &&
                `${plural(unpriced, 'request')} without a known price not included`,
            ]
              .filter(Boolean)
              .join('. '),
    },
    {
      kind: 'columns',
      series: [
        {
          label: 'Sessions',
          slot: 'stream',
          values: data.buckets.map((bucket) => bucket.sessions),
        },
      ],
      height: 84,
      tick: countTick,
      label: 'Sessions',
      reading: (at) => count(at === null ? totals.sessions : data.buckets[at].sessions),
      note: (at) =>
        at === null
          ? compared(previous?.sessions, totals.sessions, before)
          : `with ${plural(requestsAt(at), 'request')}`,
    },
    {
      kind: 'columns',
      series: [{ label: 'Failed', slot: 'bad', values: failures }],
      height: 84,
      tick: countTick,
      label: 'Failed requests',
      reading: (at) => {
        const failed = at === null ? totals.failed : failures[at];
        return <span className={failed ? 'bad' : undefined}>{count(failed)}</span>;
      },
      note: (at) => `of ${plural(at === null ? totals.requests : requestsAt(at), 'request')}`,
    },
    {
      kind: 'trace',
      values: data.buckets.map((bucket) => bucket.firstMedianMs),
      height: 84,
      tick: (value) => duration(value).replace('.0 ', ' '),
      label: 'Typical first response',
      reading: (at) =>
        duration(at === null ? totals.firstMedianMs : data.buckets[at].firstMedianMs),
      note: (at) =>
        at === null
          ? compared(previous?.firstMedianMs, totals.firstMedianMs, before, 'slower', 'faster')
          : null,
    },
    {
      kind: 'trace',
      fill: true,
      top: 1,
      values: data.buckets.map((bucket) => bucket.cacheShare),
      height: 84,
      tick: (value) => `${value * 100}%`,
      label: 'Input read from cache',
      reading: (at) => {
        const part = at === null ? null : data.buckets[at].cacheShare;
        if (at !== null) return part === null ? NONE : share(part, 1);
        return input ? share(totals.tokens.cacheRead, input) : NONE;
      },
      note: (at) =>
        at === null ? `${count(totals.tokens.cacheRead)} of ${count(input)} tokens` : null,
    },
  ];
  return (
    <section className="card activity" aria-label="Activity">
      <Sprockets />
      <Recorder
        channels={channels}
        labels={dates.map(data.unit === 'hour' ? hour : day)}
        titles={titles}
        strong={dates.map((date) =>
          data.unit === 'hour'
            ? date.getHours() === 0
            : data.unit === 'week'
              ? date.getDate() <= 7
              : date.getDay() === 1,
        )}
        onOpen={(at) =>
          go(
            `/sessions?${new URLSearchParams({
              since: data.buckets[at].at,
              ...(data.buckets[at + 1] ? { until: data.buckets[at + 1].at } : {}),
            })}`,
          )
        }
      />
      <footer>
        <ul className="legend">
          {series.map((item) => (
            <li key={item.label}>
              <i data-slot={item.slot} />
              {item.label} <b>{format(item.values.reduce((sum, value) => sum + value, 0))}</b>
            </li>
          ))}
        </ul>
        <details className="as-table">
          <summary>Show as a table</summary>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">
                    {data.unit === 'hour' ? 'Hour' : data.unit === 'week' ? 'Week' : 'Day'}
                  </th>
                  {series.map((item) => (
                    <th scope="col" className="number" key={item.label}>
                      {item.label}
                    </th>
                  ))}
                  {['Sessions', 'Failed', 'First response', 'From cache'].map((name) => (
                    <th scope="col" className="number" key={name}>
                      {name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {titles.map((title, index) =>
                  data.buckets[index].sessions ? (
                    <tr key={index}>
                      <th scope="row">{title}</th>
                      {series.map((item) => (
                        <td className="number" key={item.label}>
                          {item.values[index] ? format(item.values[index]) : NONE}
                        </td>
                      ))}
                      <td className="number">{data.buckets[index].sessions}</td>
                      <td className="number">{failures[index]}</td>
                      <td className="number">{duration(data.buckets[index].firstMedianMs)}</td>
                      <td className="number">
                        {data.buckets[index].cacheShare === null
                          ? NONE
                          : share(data.buckets[index].cacheShare, 1)}
                      </td>
                    </tr>
                  ) : null,
                )}
              </tbody>
            </table>
          </div>
        </details>
      </footer>
      <Sprockets />
    </section>
  );
}

function Models({ data }: { data: Overview }) {
  return (
    <Card title="Models">
      <div className="scroll">
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Activity</th>
              <th scope="col" className="number">
                Requests
              </th>
              <th scope="col" className="number">
                First response
              </th>
              <th scope="col" className="number" title="19 of 20 requests start responding sooner">
                Slowest 5%
              </th>
              <th scope="col" className="number">
                Tokens per second
              </th>
              <th scope="col" className="number">
                Cost
              </th>
              <th scope="col" className="number">
                Per request
              </th>
            </tr>
          </thead>
          <tbody>
            {data.models.map((stat, index) => (
              <tr key={stat.model}>
                <th scope="row">
                  <i data-slot={slotOf(data.known, stat.model)} />
                  {stat.model ? (
                    <a href={listLink(data, { model: stat.model })}>{stat.model}</a>
                  ) : (
                    nameOf(null)
                  )}
                </th>
                <td>
                  <Pulse
                    slot={slotOf(data.known, stat.model)}
                    values={data.buckets.map((bucket) => bucket.models[index].requests)}
                  />
                </td>
                <td className="number">
                  {count(stat.requests)}
                  {stat.failed > 0 && <small className="bad"> {stat.failed} failed</small>}
                </td>
                <td className="number">{duration(stat.firstMedianMs)}</td>
                <td className="number">{duration(stat.slowMs)}</td>
                <td className="number">
                  {stat.tokensPerSecond === null ? NONE : Math.round(stat.tokensPerSecond)}
                </td>
                <td className="number">{stat.priced ? money(stat.costMicros) : NONE}</td>
                <td className="number">
                  {stat.priced ? money(stat.costMicros / stat.priced) : NONE}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** One model's requests over the period, on its own scale. */
function Pulse({ values, slot }: { values: number[]; slot: Slot }) {
  const most = Math.max(1, ...values);
  return (
    <svg
      className="pulse"
      viewBox={`0 0 ${values.length} 100`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {values.map((value, index) =>
        value ? (
          <rect
            key={index}
            data-slot={slot}
            x={index + 0.12}
            width={0.76}
            y={100 - Math.max(8, (value / most) * 100)}
            height={Math.max(8, (value / most) * 100)}
          />
        ) : null,
      )}
    </svg>
  );
}

function Attention({ data }: { data: Overview }) {
  const groups = data.findings.toSorted((a, b) => bySeverity(a, b) || b.sessions - a.sessions);
  return (
    <Card title="Worth your attention">
      {groups.length ? (
        <ul className="attention">
          {groups.map((group) => (
            <li key={group.ruleId} data-severity={group.severity}>
              <a href={listLink(data, { rule: group.ruleId })}>
                {RULES[group.ruleId]?.label ?? group.latest.title}
              </a>
              <span className="number">{plural(group.sessions, 'session')}</span>
              <p>
                <span className="quiet">Latest:</span>{' '}
                <a
                  href={`#/sessions/${group.latest.sessionId}/findings/${group.ruleId.split('/')[0]}`}
                >
                  {group.latest.title}
                </a>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="quiet">Nothing stood out in this period</p>
      )}
    </Card>
  );
}

function Tools({ data }: { data: Overview }) {
  const top = data.tools.slice(0, 8);
  return (
    <Card title="Tools your agents called">
      {top.length ? (
        <ToolBars items={top} />
      ) : (
        <p className="quiet">No tool calls were recorded in this period</p>
      )}
      {data.tools.length > top.length && (
        <p className="card-note">
          And {plural(data.tools.length - top.length, 'more tool', 'more tools')}
        </p>
      )}
    </Card>
  );
}

export function ToolBars({
  items,
}: {
  items: Array<{ name: string; calls: number; errors: number; resultBytes: number }>;
}) {
  const most = Math.max(...items.map((tool) => tool.calls));
  return (
    <ul className="bars">
      {items.map((tool) => (
        <li key={tool.name}>
          <span className="mono">{tool.name}</span>
          <span className="number">
            {tool.errors > 0 && <small className="bad">{plural(tool.errors, 'error')}</small>}
            <small className="quiet">{bytes(tool.resultBytes)}</small>
            {plural(tool.calls, 'call')}
          </span>
          <i style={{ width: `${(tool.calls / most) * 100}%` }}>
            {tool.errors > 0 && <i style={{ width: `${(tool.errors / tool.calls) * 100}%` }} />}
          </i>
        </li>
      ))}
    </ul>
  );
}

function SessionsCard() {
  const [sort, setSort] = useState<'newest' | 'cost'>('newest');
  const { data } = useApi<SessionList>(`/sessions?sort=${sort}&limit=5`, 'all');
  const shown = useHeld(data);
  return (
    <Card
      title="Sessions"
      aside={
        <Segmented
          label="Order"
          options={[
            ['newest', 'Newest'],
            ['cost', 'Most expensive'],
          ]}
          value={sort}
          onChange={setSort}
        />
      }
    >
      <ul className="recent">
        {shown?.items.map((session) => (
          <li key={session.id}>
            <a href={`#/sessions/${session.id}`}>
              <Strip marks={session.strip} />
              <span className="name">
                <b>{titleOf(session)}</b>
                <small className="quiet">
                  {session.model ?? session.provider}, {when(session.createdAt)}
                </small>
              </span>
              <State state={session.state} />
              <span className="number">{duration(session.durationMs)}</span>
              <span className="number">{money(session.costMicros)}</span>
            </a>
          </li>
        ))}
      </ul>
      <a className="card-link" href="#/sessions">
        {shown ? `All ${plural(shown.total.sessions, 'session')}` : 'All sessions'}
      </a>
    </Card>
  );
}
