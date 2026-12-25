import { useEffect, useMemo, useState } from 'react';
import { addCost, noCost, splitTime, tokenParts, findingPath } from '../../shared/insights';
import { flightStrip } from '../../shared/flight';
import {
  type ComparedSide,
  type Comparison,
  type SessionCard,
  type SessionList,
  send,
} from '../api';
import { Card, Lines, Segmented, Shares, type Slot, Strip } from '../charts';
import {
  change,
  count,
  duration,
  money,
  countTick,
  times,
  moneyTick,
  NONE,
  percentOff,
  plural,
  titleOf,
  when,
} from '../format';
import { go, useApi, useTitle } from '../hooks';
import { Text } from '../RequestDetail';
import { costShares, timeShares } from '../shares';
import { ComparePreview, Empty } from '../Blank';
import { Problem, RequestLink, State } from '../ui';

const path = (left?: string, right?: string) =>
  `/compare/${[left, right].filter(Boolean).join('/')}`;

export function ComparePage({ left, right }: { left?: string; right?: string }) {
  useTitle('Compare');
  const [data, setData] = useState<Comparison>();
  const [error, setError] = useState<Error>();
  const list = useApi<SessionList>('/sessions?limit=200', 'all');
  const ready = left && right && left !== right;
  useEffect(() => {
    setError(undefined);
    if (!ready) return setData(undefined);
    let current = true;
    send<Comparison>('POST', '/comparisons', { sessionIds: [left, right] }).then(
      (result) => current && setData(result),
      (reason) => current && setError(reason as Error),
    );
    return () => void (current = false);
  }, [left, right, ready]);

  const sessions = list.data?.items ?? [];
  const shown = data && data.left.session.id === left && data.right.session.id === right;
  return (
    <div className="page compare-page">
      <header className="page-head">
        <div>
          <h1>Compare sessions</h1>
          <p className="quiet">
            Put two runs of the same task next to each other to see what a model, prompt or setting
            changed
          </p>
        </div>
        {ready && (
          <div className="actions">
            <a className="button" href={`#${path(right, left)}`}>
              Swap
            </a>
          </div>
        )}
      </header>
      {sessions.length > 1 && (
        <div className="pickers">
          <Picker
            slot="a"
            label="First session"
            value={left}
            taken={right}
            sessions={sessions}
            side={shown ? data.left : undefined}
            onPick={(id) => go(path(id, right))}
          />
          <Picker
            slot="b"
            label="Second session"
            value={right}
            taken={left}
            sessions={sessions}
            side={shown ? data.right : undefined}
            onPick={(id) => go(left ? path(left, id) : path(id))}
          />
        </div>
      )}
      {error && <Problem error={error} />}
      {list.data && sessions.length < 2 && !ready && <ComparePreview session={sessions[0]} />}
      {!ready && sessions.length > 1 && <Suggestions sessions={sessions} />}
      {shown && <Result data={data} />}
    </div>
  );
}

function Picker({
  slot,
  label,
  value = '',
  taken,
  sessions,
  side,
  onPick,
}: {
  slot: Slot;
  label: string;
  value?: string;
  taken?: string;
  sessions: SessionCard[];
  side?: ComparedSide;
  onPick: (id: string) => void;
}) {
  const strip = useMemo(() => side && flightStrip(side.requests), [side]);
  const known = sessions.some((session) => session.id === value);
  return (
    <div className="picker" data-side={slot}>
      <label>
        <span>
          <i data-slot={slot} />
          {label}
        </span>
        <select
          value={value}
          onChange={(event) => event.target.value && onPick(event.target.value)}
        >
          {!value && <option value="">Choose a session</option>}
          {value && !known && (
            <option value={value}>{side ? titleOf(side.session) : 'Selected session'}</option>
          )}
          {sessions.map((session) => (
            <option key={session.id} value={session.id} disabled={session.id === taken}>
              {`${titleOf(session)} (${[session.model, when(session.createdAt)].filter(Boolean).join(', ')})`}
            </option>
          ))}
        </select>
      </label>
      {side && strip && (
        <>
          <Strip marks={strip} />
          <p className="quiet">
            <State state={side.session.state} />
            <span>{side.session.model ?? side.session.provider}</span>
            <a href={`#/sessions/${side.session.id}`}>Open session</a>
          </p>
        </>
      )}
    </div>
  );
}

/** Sessions that share a tag or a prompt are probably attempts at the same thing. */
function Suggestions({ sessions }: { sessions: SessionCard[] }) {
  const pairs = useMemo(() => {
    const groups = new Map<string, SessionCard[]>();
    for (const session of sessions)
      for (const key of [
        ...session.tags.map((tag) => `Both tagged ${tag}`),
        ...(session.title ? [`Same prompt\n${session.title}`] : []),
      ])
        groups.set(key, [...(groups.get(key) ?? []), session]);
    const seen = new Set<string>();
    // A tag on many sessions, such as "bug", says little about any two of them.
    const loose = ([key, group]: [string, SessionCard[]]) =>
      key.startsWith('Both tagged') && group.length > 3 ? 1 : 0;
    return [...groups]
      .sort((a, b) => loose(a) - loose(b))
      .flatMap(([key, [second, ...rest]]) => {
        // Two runs with different models say more than two with the same one.
        const first = rest.find((session) => session.model !== second.model) ?? rest[0];
        if (!first) return [];
        const id = `${first.id}/${second.id}`;
        if (seen.has(id)) return [];
        seen.add(id);
        return [{ id, why: key.split('\n')[0], first, second }];
      })
      .slice(0, 6);
  }, [sessions]);
  if (!pairs.length)
    return (
      <Empty title="Choose two sessions above" art="search">
        <p>
          Two runs of the same task tell you the most. Give both the same tag, and PaaLog suggests
          them here
        </p>
      </Empty>
    );
  return (
    <Card title="Likely pairs">
      <ul className="pairs">
        {pairs.map(({ id, why, first, second }) => (
          <li key={id}>
            <a href={`#/compare/${id}`}>
              {[first, second].map((session, index) => (
                <span key={session.id}>
                  <Strip marks={session.strip} />
                  <b>
                    <i data-slot={index ? 'b' : 'a'} />
                    {titleOf(session)}
                  </b>
                  <small className="quiet">
                    {session.model ?? session.provider}, {when(session.createdAt)}
                  </small>
                </span>
              ))}
              <small className="quiet">{why}</small>
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------- result

type Metric = {
  label: string;
  value: (side: ComparedSide) => number | null | undefined;
  format: (value: number | null | undefined) => string;
};
const model = (side: ComparedSide) => {
  const time = splitTime(side.requests);
  return time.waiting + time.responding;
};
const input = (side: ComparedSide) => tokenParts(side.requests.map((request) => request.usage));
const hasUsage = (side: ComparedSide) => side.requests.some((request) => request.usage);
const calls = (side: ComparedSide) => side.tools.reduce((sum, tool) => sum + tool.calls, 0);
const errors = (side: ComparedSide) => side.tools.reduce((sum, tool) => sum + tool.errors, 0);
const readable = (side: ComparedSide) => side.session.captureMode === 'content';

const METRICS: Metric[] = [
  { label: 'Estimated cost', value: (side) => side.cost.amountMicros, format: money },
  { label: 'Duration', value: (side) => side.session.durationMs, format: duration },
  { label: 'Time in the model', value: model, format: duration },
  { label: 'Requests', value: (side) => side.session.requestCount, format: count },
  { label: 'Failed requests', value: (side) => side.session.errorCount, format: count },
  {
    label: 'Largest context',
    value: (side) =>
      hasUsage(side)
        ? Math.max(...side.requests.map((request) => request.usage?.input ?? 0))
        : null,
    format: count,
  },
  { label: 'Tokens in', value: (side) => side.session.tokens?.input, format: count },
  {
    label: 'Read from cache',
    value: (side) => (hasUsage(side) ? input(side).cacheRead : null),
    format: count,
  },
  { label: 'Tokens out', value: (side) => side.session.tokens?.output, format: count },
  { label: 'Tool calls', value: (side) => (readable(side) ? calls(side) : null), format: count },
  { label: 'Tool errors', value: (side) => (readable(side) ? errors(side) : null), format: count },
  { label: 'Findings', value: (side) => side.findings.length, format: count },
];

function Result({ data }: { data: Comparison }) {
  const sides = [data.left, data.right];
  return (
    <>
      <Verdict {...data} />
      <div className="columns even">
        <Card title="Side by side">
          <table className="versus">
            <thead className="sr-only">
              <tr>
                <th scope="col">Measure</th>
                <th scope="col">First, then second session</th>
                <th scope="col">Second compared with first</th>
              </tr>
            </thead>
            <tbody>
              {METRICS.map(({ label, value, format }) => {
                const values = sides.map(value);
                const top = Math.max(...values.map((amount) => amount ?? 0));
                return (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    <td>
                      {values.map((amount, index) => (
                        <span key={index}>
                          <i
                            data-slot={index ? 'b' : 'a'}
                            style={{ width: top && amount ? `${(amount / top) * 100}%` : 0 }}
                          />
                          {format(amount)}
                        </span>
                      ))}
                    </td>
                    <td className="number">{change(values[0], values[1])}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
        <div className="stack">
          <Race sides={sides} />
          <Card title="Cost and time, split">
            <div className="twin">
              {sides.map((side, index) => {
                const cost = side.requests.reduce(
                  (sum, request) => addCost(sum, request.cost),
                  noCost(),
                );
                return (
                  <div key={side.session.id}>
                    <h3>
                      <i data-slot={index ? 'b' : 'a'} />
                      {index ? 'Second' : 'First'}
                    </h3>
                    {side.cost.amountMicros === null ? (
                      <p className="quiet">Cost unknown</p>
                    ) : (
                      <Shares parts={costShares(cost)} format={money} />
                    )}
                    <Shares parts={timeShares(side.requests)} format={duration} />
                  </div>
                );
              })}
            </div>
          </Card>
        </div>
      </div>
      <Answers sides={sides} />
      <div className="columns even">
        <ToolsVersus sides={sides} />
        <FindingsVersus sides={sides} />
      </div>
      <ul className="caveats">
        {data.caveats.map((caveat) => (
          <li key={caveat}>{caveat}</li>
        ))}
      </ul>
    </>
  );
}

/** The differences in words, largest first, without calling either session better. */
function Verdict({ left, right }: Comparison) {
  const facts = [
    { a: left.cost.amountMicros, b: right.cost.amountMicros, more: 'cost', kind: 'cost' },
    { a: left.session.durationMs, b: right.session.durationMs, more: 'took', kind: 'time' },
    { a: left.session.requestCount, b: right.session.requestCount, more: 'used', kind: 'requests' },
  ].flatMap(({ a, b, more, kind }) => {
    if (!a || !b) return [];
    const ratio = b / a;
    const by = ratio >= 2 ? times(ratio) : percentOff(ratio);
    if (Math.abs(ratio - 1) < 0.05) {
      const same = {
        cost: 'cost about the same',
        time: 'took about as long',
        requests: 'used about as many requests',
      };
      return [{ weight: 0, text: same[kind as keyof typeof same] }];
    }
    const text =
      ratio >= 2
        ? `${more} ${by} ${kind === 'requests' ? 'as many requests' : kind === 'time' ? 'as long' : 'as much'}`
        : `${more} ${by} ${kind === 'requests' ? `${ratio > 1 ? 'more' : 'fewer'} requests` : kind === 'time' ? (ratio > 1 ? 'longer' : 'less time') : ratio > 1 ? 'more' : 'less'}`;
    return [{ weight: Math.abs(Math.log(ratio)), text }];
  });
  facts.sort((a, b) => b.weight - a.weight);
  const models = [left, right].map((side) => side.session.model);
  return (
    <p className="verdict">
      {facts.length ? (
        <>
          Compared with the first, the <b>second session</b>{' '}
          {new Intl.ListFormat('en').format(facts.map((fact) => fact.text))}.
        </>
      ) : (
        'These sessions have no cost, time or requests in common to compare.'
      )}{' '}
      <span className="quiet">
        {models[0] && models[1]
          ? models[0] === models[1]
            ? `Both used ${models[0]}.`
            : `It used ${models[1]} instead of ${models[0]}.`
          : ''}
      </span>
    </p>
  );
}

type Track = 'context' | 'cost' | 'time';
function Race({ sides }: { sides: ComparedSide[] }) {
  const [track, setTrack] = useState<Track>('context');
  const series = sides.map((side, index) => {
    let sum = 0;
    return {
      label: index ? 'Second' : 'First',
      slot: (index ? 'b' : 'a') as Slot,
      known: side.requests.some((request) =>
        track === 'context'
          ? request.usage?.input != null
          : track === 'cost'
            ? request.costMicros !== null
            : true,
      ),
      values: side.requests.map((request) => {
        if (track === 'context') return request.usage?.input ?? 0;
        sum += (track === 'cost' ? request.costMicros : request.durationMs) ?? 0;
        return sum;
      }),
    };
  });
  const [format, tick] =
    track === 'cost'
      ? [money, moneyTick]
      : track === 'time'
        ? [duration, (ms: number) => (ms ? duration(ms) : '0')]
        : [count, countTick];
  return (
    <Card
      title="Request by request"
      aside={
        <Segmented
          label="Measure"
          options={[
            ['context', 'Context'],
            ['cost', 'Cost so far'],
            ['time', 'Model time so far'],
          ]}
          value={track}
          onChange={setTrack}
        />
      }
    >
      <ul className="legend">
        {series.map((item) => (
          <li key={item.slot}>
            <i data-slot={item.slot} />
            {item.label}{' '}
            <b>{item.known && item.values.length ? format(item.values.at(-1)!) : NONE}</b>
          </li>
        ))}
      </ul>
      {series.some((item) => item.known) ? (
        <Lines
          series={series.filter((item) => item.known)}
          format={format}
          tick={tick}
          unit="Request"
        />
      ) : (
        <p className="quiet">
          {track === 'cost' ? 'No request has a known cost' : 'No request has token counts'}
        </p>
      )}
    </Card>
  );
}

function Answers({ sides }: { sides: ComparedSide[] }) {
  if (!sides.some(readable)) return null;
  const same = sides[0].story.prompts[0] === sides[1].story.prompts[0];
  return (
    <Card title="Prompts and answers">
      {same && sides[0].story.prompts[0] && (
        <div className="story">
          <h3>Both were asked</h3>
          <Text text={sides[0].story.prompts[0]} />
        </div>
      )}
      <div className="twin wide">
        {sides.map(({ session, story }, index) => (
          <div className="story" key={session.id}>
            {!same && (
              <>
                <h3>
                  <i data-slot={index ? 'b' : 'a'} />
                  {index ? 'Second' : 'First'} was asked
                </h3>
                <Text text={story.prompts[0] ?? 'Not recorded'} />
              </>
            )}
            <h3>
              <i data-slot={index ? 'b' : 'a'} />
              {index ? 'Second' : 'First'} answered{' '}
              {story.answer && (
                <RequestLink sessionId={session.id} sequence={story.answer.sequence} />
              )}
            </h3>
            {story.answer ? (
              <Text text={story.answer.text} />
            ) : (
              <p className="quiet">No answer was recorded</p>
            )}
            {session.outcome && <p className="card-note">Your outcome: {session.outcome}</p>}
          </div>
        ))}
      </div>
    </Card>
  );
}

function ToolsVersus({ sides }: { sides: ComparedSide[] }) {
  const names = [...new Set(sides.flatMap((side) => side.tools.map((tool) => tool.name)))];
  const rows = names
    .map((name) => ({
      name,
      tools: sides.map((side) => side.tools.find((tool) => tool.name === name)),
    }))
    .sort((a, b) => sumCalls(b.tools) - sumCalls(a.tools));
  const top = Math.max(1, ...rows.flatMap((row) => row.tools.map((tool) => tool?.calls ?? 0)));
  return (
    <Card title="Tools">
      {rows.length ? (
        <table className="versus">
          <tbody>
            {rows.slice(0, 10).map(({ name, tools }) => (
              <tr key={name}>
                <th scope="row" className="mono">
                  {name}
                </th>
                <td>
                  {tools.map((tool, index) => (
                    <span key={index}>
                      <i
                        data-slot={index ? 'b' : 'a'}
                        style={{ width: `${((tool?.calls ?? 0) / top) * 100}%` }}
                      />
                      {tool?.calls ?? 0}
                      {tool && tool.errors > 0 && (
                        <small className="bad">{plural(tool.errors, 'error')}</small>
                      )}
                    </span>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="quiet">Neither session recorded a tool call</p>
      )}
    </Card>
  );
}
const sumCalls = (tools: Array<{ calls: number } | undefined>) =>
  tools.reduce((sum, tool) => sum + (tool?.calls ?? 0), 0);

function FindingsVersus({ sides }: { sides: ComparedSide[] }) {
  const rules = sides.map((side) => new Set(side.findings.map((finding) => finding.ruleId)));
  const groups = [
    { title: 'Only in the first', items: sides[0].findings.filter((f) => !rules[1].has(f.ruleId)) },
    {
      title: 'Only in the second',
      items: sides[1].findings.filter((f) => !rules[0].has(f.ruleId)),
    },
    {
      title: 'In both',
      items: sides
        .flatMap((side) => side.findings)
        .filter((f) => rules.every((set) => set.has(f.ruleId))),
    },
  ].filter((group) => group.items.length);
  return (
    <Card title="Findings">
      {groups.length ? (
        groups.map((group) => (
          <div className="finding-group" key={group.title}>
            <h3>{group.title}</h3>
            <ul className="attention">
              {group.items.map((finding) => (
                <li key={finding.id} data-severity={finding.severity}>
                  <a
                    href={`#/sessions/${finding.sessionId}/findings/${findingPath(
                      finding,
                      sides.find((side) => side.session.id === finding.sessionId)!.findings,
                    )}`}
                  >
                    {finding.title}
                  </a>
                  {group.title === 'In both' && (
                    <span className="quiet">
                      {finding.sessionId === sides[0].session.id ? 'First' : 'Second'}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))
      ) : (
        <p className="quiet">Nothing stood out in either session</p>
      )}
    </Card>
  );
}
