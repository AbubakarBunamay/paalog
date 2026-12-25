import { Download, Pencil, Search, Trash2 } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import {
  type Annotation,
  type CostEstimate,
  type Diagnostic,
  type PricedRequest,
  type Session,
  type Status,
  type Story,
  type ToolCall,
  download,
  send,
  type ApiError,
} from '../api';
import { splitTime, tokenParts, toolStats } from '../../shared/insights';
import { Card, Segmented } from '../charts';
import { Flight } from '../Flight';
import {
  bytes,
  count,
  duration,
  isLive,
  money,
  NONE,
  plural,
  share,
  titleOf,
  when,
} from '../format';
import { go, useApi, useDraft, useTitle } from '../hooks';
import { RequestDetail, Text } from '../RequestDetail';
import { Empty, WaitingForRequest } from '../Blank';
import { Dialog, Fold, ICON, Problem, RequestLink, State } from '../ui';
import { destinations } from '../../shared/network';
import { Findings } from './Findings';
import { Endpoints } from './Endpoints';
import { Notes } from './Notes';
import { sessionsPath } from './Sessions';
import { Summary } from './Summary';

type Items<T> = { items: T[] };
type Tab = 'summary' | 'requests' | 'findings' | 'tools' | 'endpoints' | 'notes';
const TABS: Tab[] = ['requests', 'findings', 'tools', 'endpoints', 'notes'];

export function SessionPage({ id, rest, status }: { id: string; rest: string[]; status: Status }) {
  const base = `/sessions/${encodeURIComponent(id)}`;
  const session = useApi<Session>(base, id);
  const requests = useApi<Items<PricedRequest>>(`${base}/requests`, id);
  const findings = useApi<Items<Diagnostic>>(`${base}/diagnostics`, id);
  const tools = useApi<Items<ToolCall>>(`${base}/tools`, id);
  const notes = useApi<Items<Annotation>>(`${base}/annotations`, id);
  const cost = useApi<CostEstimate>(`${base}/cost`, id);
  const story = useApi<Story>(`${base}/story`, id);
  const [dialog, setDialog] = useState<'edit' | 'export' | 'delete' | null>(null);
  const [draft, setDraft] = useDraft(`new ${id}`);
  useTitle(session.data ? titleOf(session.data) : 'Session');

  const tab = TABS.find((name) => name === rest[0]) ?? 'summary';
  const picked = tab === 'requests' && rest[1] ? Number(rest[1]) : null;
  const live = Boolean(session.data && isLive(session.data.state));
  // Someone who watched the recording stays on its newest request when it ends.
  const watched = useRef(false);
  if (live) watched.current = true;

  // Narrow screens show the list or one request, so opening either hides what had the focus.
  const before = useRef(picked);
  useEffect(() => {
    const [from, to] = [before.current, picked];
    before.current = picked;
    if (from === to || tab !== 'requests') return;
    const target = document.querySelector<HTMLElement>(
      to === null ? '.requests [aria-current]' : '.detail .back',
    );
    if (target?.offsetParent && (to !== null || document.activeElement === document.body))
      target.focus({ preventScroll: true });
  }, [picked, tab]);

  // Also when it was on screen a moment ago: someone deleted it elsewhere.
  if (session.error && (!session.data || (session.error as ApiError).status === 404))
    return (
      <Empty title="This session is not available" art="torn" page>
        <p>
          {(session.error as ApiError).status === 404
            ? 'It was deleted, it ended without a request, or it is in another data folder'
            : session.error.message}
        </p>
        <a className="button" href={`#${sessionsPath()}`}>
          All sessions
        </a>
      </Empty>
    );
  if (!session.data || !requests.data) return null;

  const data = session.data;
  const items = requests.data.items;
  // Follow the newest request while recording, until one is picked.
  const fallback = watched.current ? items.at(-1) : items[0];
  const selected = items.find((item) => item.sequence === picked) ?? fallback;
  const select = (sequence: number, step = false) =>
    go(`/sessions/${id}/requests/${sequence}`, { replace: step });
  const capture = status.capture?.sessionId === id ? status.capture : null;

  const tabs: Array<[Tab, string, number | null]> = [
    ['summary', 'Summary', null],
    ['requests', 'Requests', items.length],
    ['findings', 'Findings', findings.data?.items.length ?? 0],
    ['tools', 'Tool calls', tools.data?.items.length ?? 0],
    ['endpoints', 'Endpoints', destinations(items, data).length],
    ['notes', 'Notes', notes.data?.items.length ?? 0],
  ];

  return (
    <div className="page session" data-picked={picked !== null || undefined}>
      <header className="page-head">
        <div>
          <a className="crumb" href={`#${sessionsPath()}`}>
            Sessions
          </a>
          <h1 title={titleOf(data)}>{titleOf(data)}</h1>
          <p className="quiet">
            <State state={data.state} />
            {[
              data.model ?? data.provider,
              when(data.createdAt),
              data.source === 'import' && 'imported',
              data.captureMode === 'metadata' && 'timings and sizes only',
              ...data.tags,
            ]
              .filter(Boolean)
              .map((item, index) => (
                <span key={index}>{item}</span>
              ))}
          </p>
          {data.outcome && <p className="outcome">{data.outcome}</p>}
        </div>
        <div className="actions">
          <button type="button" className="button" onClick={() => setDialog('edit')}>
            <Pencil {...ICON} />
            Edit
          </button>
          <button type="button" className="button" onClick={() => setDialog('export')}>
            <Download {...ICON} />
            Export
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Delete session"
            title={live ? 'Stop recording before deleting' : 'Delete session'}
            disabled={live}
            onClick={() => setDialog('delete')}
          >
            <Trash2 {...ICON} />
          </button>
        </div>
      </header>

      {items.length === 0 ? (
        capture ? (
          <WaitingForRequest capture={capture} />
        ) : live ? (
          <Empty title="Waiting for the first request" art="loaded" running>
            <p>
              Another PaaLog on this computer is recording this session. Its terminal shows the
              address your client needs
            </p>
          </Empty>
        ) : data.source === 'import' ? (
          <Empty title="No requests in this session" art="ended">
            <p>The imported file holds none</p>
          </Empty>
        ) : (
          <Empty title="No requests in this session" art="ended">
            <p>
              The recording ended before your client sent anything. Most often the client was using
              another address
            </p>
            <a className="button" href="#/connect">
              Check the address
            </a>
          </Empty>
        )
      ) : (
        <>
          <nav className="tabs" aria-label="Session sections">
            {tabs.map(([name, label, amount]) => (
              <a
                key={name}
                href={`#/sessions/${id}${name === 'summary' ? '' : `/${name}`}`}
                aria-current={tab === name ? 'page' : undefined}
              >
                {label} {amount !== null && <span>{amount}</span>}
              </a>
            ))}
          </nav>
          {tab === 'summary' && (
            <>
              <Totals session={data} cost={cost.data} requests={items} />
              <Summary
                session={data}
                requests={items}
                tools={tools.data?.items ?? []}
                findings={findings.data?.items ?? []}
                story={story.data}
                onSelect={select}
              />
            </>
          )}
          {tab === 'requests' && selected && (
            <Flight
              compact
              requests={items}
              tools={tools.data?.items ?? []}
              selected={selected.sequence}
              onSelect={(sequence) => select(sequence)}
            />
          )}
          {tab === 'requests' && selected && (
            <div className="split">
              <RequestList
                items={items}
                selected={selected.sequence}
                onSelect={select}
                base={base}
              />
              <RequestDetail
                key={selected.id}
                request={selected}
                findings={findings.data?.items ?? []}
                notes={notes.data?.items ?? []}
                count={items.length}
                onStep={(step) => {
                  const at = items.indexOf(selected) + step;
                  if (items[at]) select(items[at].sequence, true);
                }}
                atStart={selected === items[0]}
                atEnd={selected === items.at(-1)}
                onBack={() => go(`/sessions/${id}/requests`)}
              />
            </div>
          )}
          {tab === 'findings' && findings.data && (
            <Findings
              items={findings.data.items}
              requests={items}
              session={data}
              picked={rest[1]}
            />
          )}
          {tab === 'tools' && tools.data && (
            <Tools items={tools.data.items} requests={items} session={data} />
          )}
          {tab === 'endpoints' && (
            <Endpoints requests={items} session={data} picked={rest[1] ? Number(rest[1]) : null} />
          )}
          {tab === 'notes' && notes.data && (
            <Notes
              items={notes.data.items}
              requests={items}
              session={data}
              base={base}
              about={rest[1] ? Number(rest[1]) : null}
              reload={notes.reload}
              draft={draft ?? ''}
              setDraft={setDraft}
              onOutcome={() => setDialog('edit')}
            />
          )}
        </>
      )}

      {dialog === 'edit' && (
        <EditDialog
          session={data}
          base={base}
          done={session.reload}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'export' && (
        <ExportDialog session={data} base={base} onClose={() => setDialog(null)} />
      )}
      {dialog === 'delete' && (
        <DeleteDialog session={data} base={base} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

function Totals({
  session,
  cost,
  requests,
}: {
  session: Session;
  cost?: CostEstimate;
  requests: PricedRequest[];
}) {
  const partial = cost && cost.knownRequests < cost.totalRequests && cost.amountMicros !== null;
  const tokens = tokenParts(requests.map((request) => request.usage));
  const input = tokens.fresh + tokens.cacheRead + tokens.cacheWrite;
  const peak = requests.reduce(
    (most, request) => ((request.usage?.input ?? 0) > (most?.usage?.input ?? 0) ? request : most),
    requests[0],
  );
  const time = splitTime(requests);
  return (
    <dl className="stats totals">
      <Total
        label="Estimated cost"
        value={money(cost?.amountMicros)}
        note={
          partial
            ? `Covers ${cost.knownRequests} of ${cost.totalRequests} requests`
            : cost && cost.amountMicros !== null
              ? `${money(cost.amountMicros / Math.max(1, cost.knownRequests))} per request`
              : cost?.unknownModels.length
                ? 'No known price for this model'
                : 'No token counts'
        }
      />
      <Total
        label="Duration"
        value={duration(session.durationMs)}
        note={`${duration(time.waiting + time.responding)} in the model`}
      />
      <Total
        label="Requests"
        value={String(session.requestCount)}
        note={session.errorCount ? `${session.errorCount} failed` : 'None failed'}
        bad={session.errorCount > 0}
      />
      <Total
        label="Largest context"
        value={count(peak?.usage?.input)}
        note={peak?.usage?.input ? `tokens, at request ${peak.sequence}` : 'No token counts'}
      />
      <Total
        label="Read from cache"
        value={input ? share(tokens.cacheRead, input) : NONE}
        note={input ? `${count(tokens.cacheRead)} of ${count(input)} tokens` : 'No token counts'}
      />
      <Total
        label="Tokens out"
        value={count(session.tokens?.output)}
        note={
          tokens.output && time.responding
            ? `${Math.round(tokens.output / (time.responding / 1000))} per second`
            : undefined
        }
      />
    </dl>
  );
}

function Total({
  label,
  value,
  note,
  bad,
}: {
  label: string;
  value: string;
  note?: string;
  bad?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd data-bad={bad || undefined}>
        {value}
        {note && <small>{note}</small>}
      </dd>
    </div>
  );
}

function RequestList({
  items,
  selected,
  onSelect,
  base,
}: {
  items: PricedRequest[];
  selected: number;
  onSelect: (sequence: number, step?: boolean) => void;
  base: string;
}) {
  const list = useRef<HTMLOListElement>(null);
  const peak = Math.max(1, ...items.map((item) => item.usage?.input ?? 0));
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 200);
    return () => clearTimeout(timer);
  }, [typed]);
  const number = /^#?(\d+)$/.exec(query)?.[1];
  const matches = useApi<Items<number>>(
    query && !number ? `${base}/matches?q=${encodeURIComponent(query)}` : null,
  );
  const shown = number
    ? items.filter((item) => item.sequence === Number(number))
    : query && matches.data
      ? items.filter((item) => matches.data!.items.includes(item.sequence))
      : items;
  useEffect(() => {
    // Scroll the list only. scrollIntoView would also move the page.
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('[aria-current]');
    if (!box || !row) return;
    const top = row.offsetTop;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + row.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = top + row.offsetHeight - box.clientHeight;
  }, [selected]);
  function move(event: KeyboardEvent) {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = shown.findIndex((item) => item.sequence === selected) + step;
    if (!shown[index]) return;
    onSelect(shown[index].sequence, true);
    list.current?.querySelectorAll('button')[index]?.focus();
  }
  return (
    <div className="request-list">
      {items.length > 12 && (
        <label className="search">
          <Search {...ICON} />
          <input
            type="search"
            placeholder="Find text or a request number"
            aria-label="Find a request"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
      )}
      {query && !shown.length && <p className="quiet">No requests match</p>}
      <ol className="requests" ref={list} onKeyDown={move} aria-label="Requests">
        {shown.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              aria-current={item.sequence === selected || undefined}
              data-state={item.lifecycle}
              onClick={() => onSelect(item.sequence)}
            >
              <span className="sequence">{item.sequence}</span>
              <span className="summary">
                {item.summary ?? `${item.method} ${item.route}`}
                <small>
                  {item.lifecycle !== 'completed' && (
                    <State state={item.lifecycle} kind="request" />
                  )}
                  {item.usage && `${count(item.usage.input)} in, ${count(item.usage.output)} out`}
                </small>
              </span>
              <span className="time">
                {duration(item.durationMs)}
                {item.costMicros !== null && <small>{money(item.costMicros)}</small>}
              </span>
              {item.usage?.input ? (
                <i className="size" style={{ width: `${(item.usage.input / peak) * 100}%` }} />
              ) : null}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Tools({
  items,
  requests,
  session,
}: {
  items: ToolCall[];
  requests: PricedRequest[];
  session: Session;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [only, setOnly] = useState<'all' | 'errors'>('all');
  if (!items.length)
    return (
      <Empty title="No tool calls" art="tools">
        <p>
          {session.captureMode === 'metadata'
            ? 'Tool calls are read from prompts and responses, which this recording does not have'
            : requests.some(({ lifecycle }) => lifecycle === 'completed')
              ? 'The model answered without calling a tool'
              : isLive(session.state)
                ? 'No answer has come back yet'
                : requests.every(({ lifecycle }) => lifecycle === 'failed')
                  ? 'Every request failed, so the model never got to call one'
                  : 'No request was answered in full'}
        </p>
      </Empty>
    );
  const sequence = new Map(requests.map((request) => [request.id, request.sequence]));
  const stats = toolStats(items);
  const errors = items.filter((call) => call.isError).length;
  const most = Math.max(...stats.map((tool) => tool.calls));
  const shown = items.filter(
    (call) => (!picked || call.name === picked) && (only === 'all' || call.isError),
  );
  return (
    <div className="tool-page">
      <Card title="By tool">
        <div className="scroll">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col" className="number">
                  Calls
                </th>
                <th scope="col" className="number">
                  Errors
                </th>
                <th scope="col" className="number">
                  Returned
                </th>
                <th scope="col" className="number">
                  Per call
                </th>
              </tr>
            </thead>
            <tbody>
              {stats.map((tool) => (
                <tr key={tool.name} data-selected={picked === tool.name || undefined}>
                  <th scope="row">
                    <button
                      type="button"
                      className="link mono"
                      aria-pressed={picked === tool.name}
                      onClick={() => setPicked(picked === tool.name ? null : tool.name)}
                    >
                      {tool.name}
                    </button>
                    <i className="size" style={{ width: `${(tool.calls / most) * 100}%` }} />
                  </th>
                  <td className="number">{tool.calls}</td>
                  <td className={tool.errors ? 'number bad' : 'number'}>{tool.errors}</td>
                  <td className="number">{bytes(tool.resultBytes)}</td>
                  <td className="number">{bytes(Math.round(tool.resultBytes / tool.calls))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <header className="section-head">
        <h2>{picked ? `${picked} calls` : 'Every call, in order'}</h2>
        {picked && (
          <button type="button" className="link" onClick={() => setPicked(null)}>
            Show every tool
          </button>
        )}
        {errors > 0 && (
          <Segmented
            label="Show"
            options={[
              ['all', 'All'],
              ['errors', `Errors, ${errors}`],
            ]}
            value={only}
            onChange={setOnly}
          />
        )}
      </header>
      {!shown.length && <p className="quiet">No {picked} call returned an error</p>}
      <div className="tools">
        {shown.map((call) => {
          const from = sequence.get(call.requestId ?? call.resultRequestId ?? '');
          return (
            <Fold
              key={call.id}
              title={
                <>
                  <b>{call.name}</b> <span className="quiet mono">{call.argumentsText}</span>
                </>
              }
              meta={
                <>
                  {call.isError && <span className="bad">Error</span>}
                  {call.resultBytes === null ? 'no result seen' : bytes(call.resultBytes)}
                  {from !== undefined && <RequestLink sessionId={session.id} sequence={from} />}
                </>
              }
            >
              {() => (
                <>
                  <h4>Arguments</h4>
                  <Text text={call.argumentsText ?? NONE} mono />
                  <h4>Result</h4>
                  <Text text={call.resultText ?? NONE} mono />
                </>
              )}
            </Fold>
          );
        })}
      </div>
    </div>
  );
}

type DialogProps = { session: Session; base: string; onClose: () => void };

function EditDialog({ session, base, done, onClose }: DialogProps & { done: () => Promise<void> }) {
  const [error, setError] = useState<Error>();
  const form = useRef<HTMLFormElement>(null);
  const unsaved = () =>
    [...(form.current?.querySelectorAll('input') ?? [])].some(
      (input) => input.value !== input.defaultValue,
    );
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name')).trim();
    const tags = String(form.get('tags'))
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
    try {
      await send('PATCH', base, {
        // An unchanged title stays marked as coming from the prompt, so summary exports omit it.
        ...(name === titleOf(session) ? {} : { name }),
        tags,
        outcome: String(form.get('outcome')).trim() || null,
      });
      await done();
      onClose();
    } catch (reason) {
      setError(reason as Error);
    }
  }
  return (
    <Dialog title="Edit session" onClose={onClose} unsaved={unsaved}>
      <form ref={form} onSubmit={save}>
        <label>
          Name
          <input
            name="name"
            required
            maxLength={120}
            defaultValue={titleOf(session).slice(0, 120)}
          />
        </label>
        <label>
          Outcome
          <input
            name="outcome"
            maxLength={240}
            defaultValue={session.outcome ?? ''}
            placeholder="Fixed on the third attempt"
          />
        </label>
        <label>
          Tags
          <input
            name="tags"
            defaultValue={session.tags.join(', ')}
            placeholder="Separate with commas"
          />
        </label>
        {error && <Problem error={error} />}
        <footer>
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary">
            Save
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

const FORMATS = {
  html: ['Readable report', 'One page that opens in any browser'],
  json: ['PaaLog file', 'Opens in the dashboard of another PaaLog'],
} as const;

/** What a file holds, so nobody has to open it to find out. */
const manifest = (full: boolean): Array<[string, boolean]> => [
  ['Times, sizes, tokens and models', true],
  ['Findings, tags and outcome', true],
  ["The session's name and the provider's address", true],
  ['Prompts, answers and tool results', full],
  ['Title and one-line request summaries', full],
  ['Your notes', false],
  ['IP addresses and ports of connections', false],
];

function ExportDialog({ session, base, onClose }: DialogProps) {
  const [format, setFormat] = useState<keyof typeof FORMATS>('html');
  const [full, setFull] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState<Error>();
  const recorded = session.captureMode !== 'metadata';
  const save = async () => {
    const query = new URLSearchParams({
      profile: full ? 'content' : 'summary',
      format,
      ...(full ? { acknowledge: 'true' } : {}),
    });
    try {
      await download(`${base}/export?${query}`, `paalog-${session.id.slice(4, 12)}.${format}`);
      onClose();
    } catch (reason) {
      setError(reason as Error);
    }
  };
  return (
    <Dialog title="Export session" onClose={onClose} wide>
      <fieldset className="formats">
        <legend className="sr-only">Kind of file</legend>
        {(['html', 'json'] as const).map((kind) => (
          <label key={kind}>
            <input
              type="radio"
              name="format"
              className="sr-only"
              checked={format === kind}
              onChange={() => setFormat(kind)}
            />
            <ExportArt kind={kind} full={full} />
            <span>
              <b>{FORMATS[kind][0]}</b>
              <small>{FORMATS[kind][1]}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="manifest">
        <fieldset className="segmented">
          <legend className="sr-only">What to include</legend>
          {[false, true].map((everything) => (
            <label key={String(everything)}>
              <input
                type="radio"
                name="profile"
                className="sr-only"
                checked={full === everything}
                disabled={everything && !recorded}
                onChange={() => setFull(everything)}
              />
              {everything ? 'Everything' : 'Without text'}
            </label>
          ))}
        </fieldset>
        <ul>
          {manifest(full).map(([name, included]) => (
            <li key={name} data-in={included || undefined}>
              <span>{name}</span>
              <small>{included ? 'In the file' : 'Left out'}</small>
            </li>
          ))}
        </ul>
        {!recorded && <p className="quiet">This recording has no prompts or answers to include</p>}
      </div>
      {full && (
        <label className="confirm">
          <input
            type="checkbox"
            checked={reviewed}
            onChange={(event) => setReviewed(event.target.checked)}
          />
          <span>
            I will check the file for secrets before sharing it. PaaLog removes known credential
            patterns, not everything private
          </span>
        </label>
      )}
      {error && <Problem error={error} />}
      <footer>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button primary"
          disabled={full && !reviewed}
          onClick={() => void save()}
        >
          {format === 'html' ? 'Save report' : 'Save file'}
        </button>
      </footer>
    </Dialog>
  );
}

/** The report as a page and the file as a cassette, with lines of text once text is included. */
function ExportArt({ kind, full }: { kind: 'html' | 'json'; full: boolean }) {
  const bars = [14, 20, 26, 23, 32, 36, 30];
  if (kind === 'json')
    return (
      <svg viewBox="0 0 200 116" aria-hidden="true">
        <rect className="shell" x="30" y="14" width="140" height="90" rx="9" />
        <rect className="label" x="42" y="25" width="116" height="42" rx="4" />
        <path className="ink" d="M128 25h9l-14 42h-9zM144 25h9l-14 42h-9z" />
        {full && <path className="lines" d="M50 37h52M50 46h42M50 55h48" />}
        <circle className="reel" cx="76" cy="84" r="9" />
        <circle className="reel" cx="124" cy="84" r="9" />
        <path className="lines" d="M85 91h30" />
      </svg>
    );
  return (
    <svg viewBox="0 0 200 116" aria-hidden="true">
      <path className="paper" d="M44 14h112v102H44z" />
      <path className="label" d="M44 14h112v28H44z" />
      <path className="ink" d="M136 14h7l-6 16h-7zM149 14h7l-6 16h-7zM52 22h34v5H52z" />
      {bars.map((height, index) => (
        <rect
          key={index}
          className="bar"
          x={54 + index * 13.5}
          y={86 - height}
          width="10"
          height={height}
        />
      ))}
      {full ? (
        <path className="lines" d="M54 95h70M54 103h88M54 111h56" />
      ) : (
        <path className="lines" d="M54 95h28M54 103h28M116 95h28M116 103h28" />
      )}
    </svg>
  );
}

function DeleteDialog({ session, base, onClose }: DialogProps) {
  const [error, setError] = useState<Error>();
  return (
    <Dialog title="Delete this session?" onClose={onClose}>
      <p>
        {titleOf(session)} and its {plural(session.requestCount, 'request')} will be removed from
        this computer. This cannot be undone.
      </p>
      {error && <Problem error={error} />}
      <footer>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button danger"
          onClick={() =>
            send('DELETE', base).then(
              () => go(sessionsPath()),
              (reason) => setError(reason as Error),
            )
          }
        >
          Delete session
        </button>
      </footer>
    </Dialog>
  );
}
