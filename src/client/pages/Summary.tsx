import { useState } from 'react';
import { addCost, bySeverity, findingPath, noCost, RULES, toolStats } from '../../shared/insights';
import type { Diagnostic, PricedRequest, Session, Story, ToolCall } from '../api';
import { Card, Segmented, Shares } from '../charts';
import { Flight } from '../Flight';
import { bytes, count, duration, isLive, money, plural } from '../format';
import { Sprockets } from '../Recorder';
import { Text } from '../RequestDetail';
import { contextShares, costShares, timeShares } from '../shares';
import { RequestLink } from '../ui';
import { ToolBars } from './Overview';

/** One page that answers what happened, what it cost and where to look next. */
export function Summary({
  session,
  requests,
  tools,
  findings,
  story,
  onSelect,
}: {
  session: Session;
  requests: PricedRequest[];
  tools: ToolCall[];
  findings: Diagnostic[];
  story?: Story;
  onSelect: (sequence: number) => void;
}) {
  const cost = requests.reduce((sum, request) => addCost(sum, request.cost), noCost());
  const priced = requests.some((request) => request.cost);
  const total = cost.fresh + cost.cacheRead + cost.cacheWrite + cost.output;
  const stats = toolStats(tools);
  return (
    <>
      <Card title="Flight recording" className="recording">
        <Sprockets />
        <Flight requests={requests} tools={tools} selected={null} onSelect={onSelect} />
        <Sprockets />
      </Card>
      <div className="columns digest">
        <div className="stack">
          <StoryCard session={session} story={story} />
          <Look
            findings={findings}
            sessionId={session.id}
            metadata={session.captureMode === 'metadata'}
          />
          <Heaviest requests={requests} sessionId={session.id} />
        </div>
        <div className="stack">
          <Card title="Cost">
            {priced ? (
              <Shares parts={costShares(cost)} format={money}>
                {cost.saved > 0 && (
                  <p className="card-note">Without caching, about {money(total + cost.saved)}</p>
                )}
              </Shares>
            ) : (
              <p className="quiet">
                No request had both token counts and a known price. You can add prices in{' '}
                <code>pricing.json</code>
              </p>
            )}
          </Card>
          <Card title="Time">
            <Shares parts={timeShares(requests)} format={duration} />
          </Card>
          {story?.context && (
            <Card title="What filled the context">
              <Shares parts={contextShares(story.context.parts)} format={bytes}>
                <p className="card-note">
                  Measured in text at{' '}
                  <RequestLink sessionId={session.id} sequence={story.context.sequence} />
                </p>
              </Shares>
            </Card>
          )}
          {stats.length > 0 && (
            <Card title="Tools">
              <ToolBars items={stats.slice(0, 6)} />
              <a className="card-link" href={`#/sessions/${session.id}/tools`}>
                All {plural(tools.length, 'call')}
              </a>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}

function StoryCard({ session, story }: { session: Session; story?: Story }) {
  if (session.captureMode === 'metadata')
    return (
      <Card title="What happened">
        <p className="quiet">
          This recording has only timings and sizes, so the prompt and the answer are not available
        </p>
      </Card>
    );
  if (!story) return null;
  const [first, ...later] = story.prompts;
  return (
    <Card title="What happened">
      <div className="story">
        <h3>Asked</h3>
        {first ? <Text text={first} /> : <p className="quiet">No prompt was recognized</p>}
        {later.length > 0 && (
          <details className="as-table">
            <summary>{plural(later.length, 'more message')} from you</summary>
            {later.map((text, index) => (
              <Text key={index} text={text} />
            ))}
          </details>
        )}
        <h3>
          {isLive(session.state) ? 'Latest answer' : 'Last answer'}{' '}
          {story.answer && <RequestLink sessionId={session.id} sequence={story.answer.sequence} />}
        </h3>
        {story.answer ? (
          <Text text={story.answer.text} />
        ) : (
          <p className="quiet">
            {isLive(session.state) ? 'Nothing yet' : 'The model never answered with text'}
          </p>
        )}
      </div>
    </Card>
  );
}

function Look({
  findings,
  sessionId,
  metadata,
}: {
  findings: Diagnostic[];
  sessionId: string;
  metadata: boolean;
}) {
  const top = findings.toSorted(bySeverity).slice(0, 3);
  return (
    <Card title="Worth your attention">
      {top.length ? (
        <ul className="attention">
          {top.map((finding) => (
            <li key={finding.id} data-severity={finding.severity}>
              <a href={`#/sessions/${sessionId}/findings/${findingPath(finding, findings)}`}>
                {finding.title}
              </a>
              <p className="quiet">{RULES[finding.ruleId]?.advice ?? finding.explanation}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="quiet">
          {metadata
            ? 'Nothing stood out in the timings. Tool calls and context were not recorded'
            : 'Nothing stood out. PaaLog checked for failures, repeated work, large results and slow responses'}
        </p>
      )}
      {findings.length > top.length && (
        <a className="card-link" href={`#/sessions/${sessionId}/findings`}>
          All {plural(findings.length, 'finding')}
        </a>
      )}
    </Card>
  );
}

const MEASURES = {
  cost: { label: 'Cost', of: (request: PricedRequest) => request.costMicros, format: money },
  time: { label: 'Time', of: (request: PricedRequest) => request.durationMs, format: duration },
  output: {
    label: 'Output',
    of: (request: PricedRequest) => request.usage?.output,
    format: count,
  },
} as const;
type Measure = keyof typeof MEASURES;

function Heaviest({ requests, sessionId }: { requests: PricedRequest[]; sessionId: string }) {
  const usable = (Object.keys(MEASURES) as Measure[]).filter((key) =>
    requests.some((request) => MEASURES[key].of(request)),
  );
  const [wanted, setWanted] = useState<Measure>('cost');
  const measure = usable.includes(wanted) ? wanted : usable[0];
  if (!measure || requests.length < 2) return null;
  const { of, format } = MEASURES[measure];
  const top = requests
    .filter((request) => of(request))
    .sort((a, b) => of(b)! - of(a)!)
    .slice(0, 5);
  const most = of(top[0])!;
  return (
    <Card
      title="Heaviest requests"
      aside={
        usable.length > 1 && (
          <Segmented
            label="Measure"
            options={usable.map((key) => [key, MEASURES[key].label] as const)}
            value={measure}
            onChange={setWanted}
          />
        )
      }
    >
      <ol className="bars">
        {top.map((request) => (
          <li key={request.id}>
            <a href={`#/sessions/${sessionId}/requests/${request.sequence}`}>
              <b>#{request.sequence}</b> {request.summary ?? `${request.method} ${request.route}`}
            </a>
            <span className="number">{format(of(request))}</span>
            <i style={{ width: `${(of(request)! / most) * 100}%` }} />
          </li>
        ))}
      </ol>
    </Card>
  );
}
