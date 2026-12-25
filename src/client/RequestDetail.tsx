import { ArrowLeft, ChevronLeft, ChevronRight, NotebookPen, Wrench } from 'lucide-react';
import { useState } from 'react';
import type {
  Annotation,
  Diagnostic,
  Part,
  PricedRequest,
  RequestDetail as Detail,
  Turn,
} from './api';
import { splitInjected } from '../shared/conversation';
import { composition, findingPath } from '../shared/insights';
import { Shares } from './charts';
import { contextShares, costShares, tokenShares } from './shares';
import { bytes, count, duration, isLive, money, NONE, plural, pretty } from './format';
import { useApi } from './hooks';
import { CopyButton, Fold, ICON, Problem, RequestLink, State } from './ui';

export function RequestDetail({
  request,
  findings,
  notes,
  count: total,
  atStart,
  atEnd,
  onStep,
  onBack,
}: {
  request: PricedRequest;
  findings: Diagnostic[];
  notes: Annotation[];
  count: number;
  atStart: boolean;
  atEnd: boolean;
  onStep: (step: 1 | -1) => void;
  onBack: () => void;
}) {
  // The path changes with the lifecycle, so a finished response replaces the partial one.
  // Until then, what was sent can arrive while the answer is still streaming.
  const { data, error, reload } = useApi<Detail>(
    `/requests/${request.id}?at=${request.lifecycle}`,
    isLive(request.lifecycle) ? request.sessionId : null,
  );
  const { usage } = request;
  const mentions = findings.filter(
    (finding) =>
      finding.requestId === request.id ||
      finding.evidence.some((line) => /^#(\d+)/.exec(line)?.[1] === String(request.sequence)),
  );
  const written = notes.filter((note) => note.requestId === request.id).reverse();
  return (
    <article className="detail" aria-label={`Request ${request.sequence}`}>
      <header>
        <button type="button" className="button back" onClick={onBack}>
          <ArrowLeft {...ICON} />
          All requests
        </button>
        <div className="detail-head">
          <h2>
            Request {request.sequence} <State state={request.lifecycle} kind="request" />
          </h2>
          <span className="steps">
            <span className="quiet">of {total}</span>
            <a
              className="icon-button"
              href={`#/sessions/${request.sessionId}/notes/${request.sequence}`}
              aria-label="Write a note about this request"
              title="Write a note about this request"
            >
              <NotebookPen {...ICON} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label="Previous request"
              title="Previous request"
              disabled={atStart}
              onClick={() => onStep(-1)}
            >
              <ChevronLeft {...ICON} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Next request"
              title="Next request"
              disabled={atEnd}
              onClick={() => onStep(1)}
            >
              <ChevronRight {...ICON} />
            </button>
          </span>
        </div>
        <p className="quiet mono">
          {[request.model, `${request.method} ${request.route}`, request.statusCode]
            .filter(Boolean)
            .join(' · ')}{' '}
          <CopyButton text={request.id} label="Copy request ID" />
        </p>
      </header>
      <div className="panels">
        <div className="panel">
          <h3>
            Time <span>{duration(request.durationMs)}</span>
          </h3>
          {request.durationMs !== null && (
            <Shares
              format={duration}
              parts={[
                {
                  label: 'First response',
                  slot: 'wait',
                  value: Math.min(request.firstContentMs ?? request.durationMs, request.durationMs),
                },
                {
                  label: 'Responding',
                  slot: 'stream',
                  value: request.durationMs - (request.firstContentMs ?? request.durationMs),
                },
              ]}
            />
          )}
        </div>
        <div className="panel">
          <h3>
            Tokens <span>{usage && count((usage.input ?? 0) + (usage.output ?? 0))}</span>
          </h3>
          {usage ? (
            <Shares parts={tokenShares([usage])} format={count} />
          ) : (
            <p className="quiet">The API did not report any</p>
          )}
        </div>
        <div className="panel">
          <h3>
            Estimated cost <span>{request.cost && money(request.costMicros)}</span>
          </h3>
          {request.cost ? (
            <Shares parts={costShares(request.cost)} format={money} />
          ) : (
            <p className="quiet">
              {usage ? 'No known price for this model' : 'Needs token counts to estimate'}
            </p>
          )}
        </div>
      </div>
      {mentions.length > 0 && (
        <ul className="mentions" aria-label="Findings about this request">
          {mentions.map((finding) => (
            <li key={finding.id} data-severity={finding.severity}>
              <a
                href={`#/sessions/${request.sessionId}/findings/${findingPath(finding, findings)}`}
              >
                {finding.title}
              </a>
            </li>
          ))}
        </ul>
      )}
      {written.length > 0 && (
        <ul className="written" aria-label="Your notes on this request">
          {written.map((note) => (
            <li key={note.id}>
              <NotebookPen {...ICON} />
              <p>{note.note}</p>
            </li>
          ))}
        </ul>
      )}
      {request.captureWarning && (
        <p className="notice">Incomplete recording: {request.captureWarning}</p>
      )}
      {error && <Problem error={error} retry={reload} />}
      {data && <Bodies detail={data} />}
    </article>
  );
}

function Bodies({ detail }: { detail: Detail }) {
  const { request, content, view, continues } = detail;
  if (!content.length)
    return (
      <p className="notice">
        {isLive(request.lifecycle)
          ? 'Waiting for the request to finish sending'
          : `Only timings and sizes were recorded: ${bytes(request.requestBytes)} sent, ${bytes(request.responseBytes)} received`}
      </p>
    );
  const sent = view.request;
  const earlier = continues?.turns ?? 0;
  return (
    <>
      <section>
        <h3>{continues ? 'New in this request' : 'Sent'}</h3>
        {sent ? (
          <>
            {continues && (
              <Fold
                title={plural(earlier, 'earlier message')}
                meta={
                  <>
                    already part of{' '}
                    <RequestLink sessionId={request.sessionId} sequence={continues.sequence} />
                  </>
                }
              >
                {() => <Turns turns={sent.turns.slice(0, earlier)} />}
              </Fold>
            )}
            <Turns turns={sent.turns.slice(earlier)} />
            {sent.turns.length === earlier && <p className="quiet">No new messages</p>}
            {sent.system && (
              <Fold title="System prompt" meta={bytes(sent.system.length)}>
                {() => <Text text={sent.system!} />}
              </Fold>
            )}
            {sent.tools.length > 0 && (
              <Fold
                title={plural(sent.tools.length, 'tool definition')}
                meta={bytes(sent.tools.reduce((sum, tool) => sum + tool.bytes, 0))}
              >
                {() => (
                  <dl className="definitions">
                    {sent.tools.map((tool, index) => (
                      <div key={index}>
                        <dt>{tool.name}</dt>
                        <dd>{tool.description}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </Fold>
            )}
            {Object.keys(sent.settings).length > 0 && (
              <Fold title="Settings">
                {() => (
                  <dl className="definitions">
                    {Object.entries(sent.settings).map(([name, value]) => (
                      <div key={name}>
                        <dt>{name}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </Fold>
            )}
          </>
        ) : (
          <p className="quiet">PaaLog does not recognize this format. The raw body is below</p>
        )}
      </section>
      <section>
        <h3>Received</h3>
        {view.response?.error && <p className="notice bad">{view.response.error}</p>}
        {view.response?.parts.map((part, index) => (
          <PartView key={index} part={part} />
        ))}
        {!view.response?.error && !view.response?.parts.length && (
          <p className="quiet">
            {isLive(request.lifecycle) ? 'Waiting for the response' : 'No readable response'}
          </p>
        )}
        {view.response?.stopReason && (
          <p className="quiet stop">Stopped: {view.response.stopReason.replaceAll('_', ' ')}</p>
        )}
      </section>
      {sent && (
        <section>
          <h3>What filled the context</h3>
          <Shares parts={contextShares(composition(sent))} format={bytes} />
        </section>
      )}
      <section>
        <h3>Raw</h3>
        {content.map((block, index) => (
          <Fold
            key={index}
            title={block.direction === 'request' ? 'Request body' : 'Response body'}
            meta={bytes(block.bytes)}
          >
            {() => <Text text={pretty(block.text)} mono />}
          </Fold>
        ))}
      </section>
    </>
  );
}

function Turns({ turns }: { turns: Turn[] }) {
  return turns.map((turn, index) => (
    <div className="turn" key={index}>
      {/* A tool result already says what it is; the "user" role it travels under misleads. */}
      {turn.parts.some((part) => part.kind !== 'tool_result') && (
        <h4>{turn.role[0]?.toUpperCase() + turn.role.slice(1)}</h4>
      )}
      {turn.parts.map((part, at) => (
        <PartView key={at} part={part} />
      ))}
    </div>
  ));
}

const LABELS: Partial<Record<Part['kind'], string>> = {
  thinking: 'Thinking',
  tool_result: 'Tool result',
  image: 'Image',
};

function PartView({ part }: { part: Part }) {
  if (part.kind === 'text') {
    const { injected, rest } = splitInjected(part.text);
    return (
      <>
        {injected.map((block, index) => (
          <Fold
            key={index}
            title="Context added by the client"
            meta={`${/<([^>]+)>/.exec(block)?.[1]}, ${bytes(block.length)}`}
          >
            {() => <Text text={block} />}
          </Fold>
        ))}
        {(rest.trim() || !injected.length) && <Text text={rest} />}
      </>
    );
  }
  const call = part.kind === 'tool_call';
  return (
    <div className="part" data-kind={part.kind} data-error={part.isError || undefined}>
      <h5>
        {call && <Wrench {...ICON} />}
        {call ? part.name : (LABELS[part.kind] ?? part.name ?? 'Other')}
        {part.kind === 'tool_result' && part.name && <span className="quiet">{part.name}</span>}
        {part.isError && <span className="bad">Error</span>}
      </h5>
      {part.text && (
        <Text text={call ? pretty(part.text) : part.text} mono={part.kind !== 'thinking'} />
      )}
    </div>
  );
}

const CLIP_LINES = 16;
const CLIP_CHARS = 1600;

export function Text({ text, mono = false }: { text: string; mono?: boolean }) {
  const [open, setOpen] = useState(false);
  let clipped = text.slice(0, CLIP_CHARS);
  const lines = clipped.split('\n');
  if (lines.length > CLIP_LINES) clipped = lines.slice(0, CLIP_LINES).join('\n');
  const long = clipped.length < text.length;
  return (
    <div className={mono ? 'text mono' : 'text'}>
      <pre>{open || !long ? text || NONE : clipped}</pre>
      {long && (
        <div className="text-actions">
          <button type="button" className="link" onClick={() => setOpen(!open)}>
            {open ? 'Show less' : `Show all ${bytes(text.length)}`}
          </button>
          <CopyButton text={text} label="Copy text" />
        </div>
      )}
    </div>
  );
}
