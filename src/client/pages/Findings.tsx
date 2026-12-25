import { Check, Minus, NotebookPen } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  bySeverity,
  CONTENT_RULES,
  findingPath,
  RULES,
  type Severity,
  splitTime,
} from '../../shared/insights';
import type { Diagnostic, PricedRequest, Session } from '../api';
import { Card } from '../charts';
import { count, duration, into, isLive, money, NONE, plural, share } from '../format';
import { go } from '../hooks';
import { Sprockets } from '../Recorder';
import { ContextChannel, type Tape, TapeAxis, useTape } from '../SessionTape';
import { ICON, RequestLink } from '../ui';

const SEVERITY: Record<Severity, string> = {
  critical: 'Problem',
  warning: 'Worth a look',
  info: 'Good to know',
};

/** `#4 · 8.1 s` names a request. Other lines, such as "and 3 more", are plain text. */
const parse = (line: string) => {
  const [, sequence, text] = /^#(\d+)(?:\s*·)?\s*(.*)$/s.exec(line) ?? [null, null, line];
  return { sequence: sequence ? Number(sequence) : null, text };
};
const sequencesOf = (finding: Diagnostic) => [
  ...new Set(finding.evidence.flatMap((line) => parse(line).sequence ?? [])),
];

/** One finding at a time: the requests behind it on the tape, and what they mean below. */
export function Findings({
  items,
  requests,
  session,
  picked,
}: {
  items: Diagnostic[];
  requests: PricedRequest[];
  session: Session;
  /** The finding in the address. */
  picked?: string;
}) {
  const tape = useTape(requests);
  const [pointed, setPointed] = useState<number | null>(null);
  const report = useRef<HTMLDivElement>(null);
  const findings = items
    .map((finding) => ({ finding, path: findingPath(finding, items) }))
    .toSorted((a, b) => bySeverity(a.finding, b.finding));
  const current = findings.find(({ path }) => path === picked) ?? findings[0];
  const sequences = current ? sequencesOf(current.finding) : [];
  const partial = current?.finding.evidence.some((line) => parse(line).sequence === null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    // Scroll the list only. scrollIntoView would also move the page.
    const row = list.current?.querySelector<HTMLElement>('[aria-current]');
    if (row) list.current!.scrollTop = row.offsetTop - list.current!.clientHeight / 2;
  }, [picked]);
  return (
    <div className="findings-page">
      <section className="card pinboard" aria-label="Where it happened">
        <Sprockets />
        <ContextChannel
          tape={tape}
          lit={new Set(pointed === null ? sequences : [pointed])}
          onPick={(sequence) => go(`/sessions/${session.id}/requests/${sequence}`)}
          hint={
            sequences.length
              ? `${partial ? 'The first ' : ''}${plural(sequences.length, 'request')} behind this finding`
              : 'Click a request to open it'
          }
        >
          <Pins tape={tape} sequences={sequences} pointed={pointed} />
        </ContextChannel>
        <TapeAxis requests={requests} />
        <Sprockets />
      </section>
      <div className="casebook">
        {findings.length > 0 && (
          <Card title="Found" aside={<span className="quiet">{findings.length}</span>}>
            <ul className="found" ref={list}>
              {findings.map(({ finding, path }) => (
                <li key={path} data-lamp={finding.severity}>
                  <button
                    type="button"
                    aria-current={path === current.path || undefined}
                    onClick={() => {
                      setPointed(null);
                      go(`/sessions/${session.id}/findings/${path}`, { replace: true });
                      // On a narrow screen the report is below the list.
                      if (report.current!.offsetTop > list.current!.offsetTop + 200)
                        report.current!.scrollIntoView({ block: 'start' });
                    }}
                  >
                    <b>{finding.title}</b>
                    <small>{SEVERITY[finding.severity]}</small>
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        )}
        <div className="card report" ref={report}>
          {current ? (
            <Report
              key={current.path}
              finding={current.finding}
              requests={requests}
              onPoint={setPointed}
            />
          ) : (
            <>
              <AllClear metadata={session.captureMode === 'metadata'} />
              <h2>Nothing stood out{isLive(session.state) && ' so far'}</h2>
              <p className="quiet">
                {session.captureMode === 'metadata'
                  ? 'The timings look fine. This recording has nothing else, so the rest could not be checked'
                  : 'PaaLog looked for failures, repeated work, oversized results, slow responses and missing data'}
              </p>
            </>
          )}
        </div>
        <Clear items={items} metadata={session.captureMode === 'metadata'} />
      </div>
    </div>
  );
}

/** Marks the requests by number. Labels that would touch are left out, their lines stay. */
function Pins({
  tape,
  sequences,
  pointed,
}: {
  tape: Tape;
  sequences: number[];
  pointed: number | null;
}) {
  let free = -Infinity;
  return sequences
    .toSorted((a, b) => a - b)
    .map((sequence) => {
      const spot = tape.spots.get(sequence);
      if (!spot) return null;
      const x = spot.left + spot.width / 2;
      const wide = 12 + 7 * String(sequence).length;
      const labelled = x - wide / 2 > free;
      if (labelled) free = x + wide / 2 + 2;
      return (
        <g
          key={sequence}
          className="pin"
          data-lit={pointed === null || pointed === sequence || undefined}
        >
          <line x1={x} x2={x} y1={labelled ? 18 : 24} y2={96} />
          {labelled && (
            <>
              <rect x={x - wide / 2} y={1} width={wide} height={18} rx={9} />
              <text x={x} y={14} textAnchor="middle">
                {sequence}
              </text>
            </>
          )}
        </g>
      );
    });
}

function Report({
  finding,
  requests,
  onPoint,
}: {
  finding: Diagnostic;
  requests: PricedRequest[];
  onPoint: (sequence: number | null) => void;
}) {
  const sequences = new Set(sequencesOf(finding));
  const involved = requests.filter((request) => sequences.has(request.sequence));
  const lines = finding.evidence.map(parse);
  const partial = lines.some((line) => line.sequence === null);
  const start = requests[0].startedAt;
  const advice = RULES[finding.ruleId]?.advice;
  const about = involved.find((request) => request.id === finding.requestId) ?? involved[0];
  return (
    <article data-lamp={finding.severity}>
      <p className="severity">{SEVERITY[finding.severity]}</p>
      <h2>{finding.title}</h2>
      <p className="lead">{finding.explanation}</p>
      {advice && (
        <div className="advice">
          <h3>What to try</h3>
          <p>{advice}</p>
        </div>
      )}
      {involved.length > 0 && <Involved involved={involved} requests={requests} />}
      {partial && (
        <p className="quiet">These figures cover the first {plural(involved.length, 'request')}</p>
      )}
      <h3>{partial ? 'The first requests' : 'Where'}</h3>
      <ol className="log">
        {lines.map(({ sequence, text }, index) => {
          const request = requests.find((item) => item.sequence === sequence);
          return (
            <li
              key={index}
              onMouseEnter={() => onPoint(sequence)}
              onMouseLeave={() => onPoint(null)}
            >
              <div className="stamp">
                {sequence !== null && (
                  <RequestLink sessionId={finding.sessionId} sequence={sequence} />
                )}
                {request && <span>{into(start, request.startedAt)}</span>}
              </div>
              <div className="entry">
                <p>
                  {sequence === null
                    ? text
                    : (request?.summary ?? (request && `${request.method} ${request.route}`))}
                  {sequence !== null && text && <span className="measure">{text}</span>}
                </p>
                {request && (
                  <p className="quiet">
                    {[
                      duration(request.durationMs),
                      request.usage?.input != null && `${count(request.usage.input)} tokens in`,
                      request.costMicros !== null && money(request.costMicros),
                    ]
                      .filter(Boolean)
                      .join(', ')}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <footer>
        <p className="quiet">{finding.limitation}</p>
        {about && (
          <a className="button" href={`#/sessions/${finding.sessionId}/notes/${about.sequence}`}>
            <NotebookPen {...ICON} />
            Write a note
          </a>
        )}
      </footer>
    </article>
  );
}

/** What the requests in a finding took together, next to the whole session. */
function Involved({
  involved,
  requests,
}: {
  involved: PricedRequest[];
  requests: PricedRequest[];
}) {
  const measures: Array<
    [string, (items: PricedRequest[]) => number, (value: number) => string, boolean]
  > = [
    [
      'Time',
      (items) => {
        const { waiting, responding } = splitTime(items);
        return waiting + responding;
      },
      duration,
      true,
    ],
    [
      'Tokens in',
      (items) => items.reduce((sum, item) => sum + (item.usage?.input ?? 0), 0),
      count,
      involved.some((item) => item.usage?.input != null),
    ],
    [
      'Estimated cost',
      (items) => items.reduce((sum, item) => sum + (item.costMicros ?? 0), 0),
      money,
      involved.some((item) => item.costMicros !== null),
    ],
  ];
  return (
    <dl className="involved">
      {measures.map(([label, sum, format, known]) => {
        const [part, whole] = [sum(involved), sum(requests)];
        return (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              {known ? format(part) : NONE}
              {known && whole > 0 && (
                <>
                  <span className="gauge" aria-hidden="true">
                    <i style={{ width: `${(part / whole) * 100}%` }} />
                  </span>
                  <small>{share(part, whole)} of the session</small>
                </>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/**
 * What was looked at and found fine, so silence is not mistaken for a gap. Every check has a lamp,
 * lit for the ones that could be made.
 */
function AllClear({ metadata }: { metadata: boolean }) {
  const rules = Object.keys(RULES);
  const made = rules.filter((rule) => !(metadata && CONTENT_RULES.has(rule))).length;
  return (
    <div className="all-clear">
      <div aria-hidden="true">
        {rules.map((rule, index) => (
          <i key={rule} data-on={index < made || undefined} />
        ))}
      </div>
      <span>
        {made === rules.length ? `${made} checks clear` : `${made} of ${rules.length} checks made`}
      </span>
    </div>
  );
}

function Clear({ items, metadata }: { items: Diagnostic[]; metadata: boolean }) {
  const found = new Set(items.map((finding) => finding.ruleId));
  // A large result that was sent again is reported once, as the more serious of the two.
  if (found.has('repeated-large-context/v1')) found.add('large-tool-result/v1');
  const quiet = Object.entries(RULES).filter(([ruleId]) => !found.has(ruleId));
  const skipped = quiet.filter(([ruleId]) => metadata && CONTENT_RULES.has(ruleId));
  const fine = quiet.filter((rule) => !skipped.includes(rule));
  return (
    <Card title="Also checked" className="clear">
      <ul>
        {fine.map(([ruleId, { label }]) => (
          <li key={ruleId}>
            <Check {...ICON} />
            {label}
          </li>
        ))}
      </ul>
      {fine.length > 0 && <p className="card-note">None of these came up</p>}
      {skipped.length > 0 && (
        <>
          <h3>Could not check</h3>
          <ul>
            {skipped.map(([ruleId, { label }]) => (
              <li key={ruleId}>
                <Minus {...ICON} />
                {label}
              </li>
            ))}
          </ul>
          <p className="card-note">These need prompts and responses</p>
        </>
      )}
    </Card>
  );
}
