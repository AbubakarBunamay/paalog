import { Search, Trash2, Upload, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { clientName } from '../../shared/contracts';
import { RULES, SORTS } from '../../shared/insights';
import {
  type ImportPreview,
  type SessionCard,
  type SessionList,
  type Status,
  type StorageUsage,
  api,
  send,
} from '../api';
import { Empty, FirstRun, TapeKey } from '../Blank';
import { Strip } from '../charts';
import { bytes, count, duration, isLive, money, NONE, plural, titleOf, when } from '../format';
import { go, useApi, useHeld, useQuery, useTitle } from '../hooks';
import { Dialog, ICON, Problem, State } from '../ui';

const PAGE = 50;
const FILTERS = [
  ['', 'All statuses'],
  ['streaming', 'Recording'],
  ['completed', 'Completed'],
  ['failed', 'Failed'],
  ['interrupted', 'Interrupted'],
];

const SORT_LABELS: Record<(typeof SORTS)[number], string> = {
  newest: 'Newest first',
  cost: 'Most expensive',
  tokens: 'Most tokens',
  requests: 'Most requests',
  duration: 'Longest',
  findings: 'Most findings',
  size: 'Largest',
};

/** The address of the list as it was last seen, so leaving a session returns to it. */
let lastList = '/sessions';
export const sessionsPath = () => lastList;

export function SessionsPage({ status }: { status: Status }) {
  useTitle('Sessions');
  // Filters live in the address, so links can set them and Back restores them.
  const address = useQuery();
  const filters = new URLSearchParams(address);
  const [query, state, model, rule, since, until] = [
    'q',
    'status',
    'model',
    'rule',
    'since',
    'until',
  ].map((name) => filters.get(name) ?? '');
  const sort = filters.get('sort') ?? 'newest';
  const limit = Number(filters.get('limit')) || PAGE;
  useEffect(() => void (lastList = `/sessions${address && `?${address}`}`), [address]);
  const set = (changes: Record<string, string>) => {
    const next = new URLSearchParams(address);
    if (!('limit' in changes)) next.delete('limit');
    for (const [name, value] of Object.entries(changes))
      if (value) next.set(name, value);
      else next.delete(name);
    go(`/sessions${next.size ? `?${next}` : ''}`, { replace: true });
  };
  const [typed, setTyped] = useState(query);
  const sent = useRef(query);
  if (sent.current !== query) {
    // Changed from outside the box, such as by a link or Clear filters.
    sent.current = query;
    setTyped(query);
  }
  const [selected, setSelected] = useState<string[]>([]);
  const [importing, setImporting] = useState<File | null>(null);
  const [deleting, setDeleting] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const text = typed.trim();
    if (text === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = text;
      set({ q: text });
    }, 200);
    return () => clearTimeout(timer);
  });

  const params = new URLSearchParams({ q: query, status: state, model, rule, since, until, sort });
  params.set('limit', String(limit));
  const { data, error, reload } = useApi<SessionList>(`/sessions?${params}`, 'all');
  // Keep the previous rows on screen while the next search loads.
  const list = useHeld(data);
  const items = list?.items;
  const { data: usage } = useApi<StorageUsage>('/storage', 'all');
  const filtered = Boolean(query || state || model || rule || since || until);
  const inUse = (
    [
      ['q', query && `“${query}”`],
      ['status', FILTERS.find(([value]) => value === state)?.[1] ?? state],
      ['model', model],
      ['rule', rule && (RULES[rule]?.label ?? rule)],
      ['since', since && `Since ${when(since)}`],
      ['until', until && `Until ${when(until)}`],
    ] satisfies Array<[string, string]>
  ).filter(([name, label]) => label && (name !== 'status' || state));
  const visible = items ?? [];
  // Only rows on screen count, so a filter cannot hide something about to be deleted.
  const chosen = visible.filter((session) => selected.includes(session.id));
  const every = visible.length > 0 && chosen.length === visible.length;
  const toggle = (id: string) =>
    setSelected((before) =>
      before.includes(id) ? before.filter((item) => item !== id) : [...before, id],
    );

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Sessions</h1>
          <p className="quiet">
            {status.mode === 'demo'
              ? 'Made-up sessions, so you can look around before recording your own'
              : 'Every run you recorded on this computer'}
          </p>
        </div>
        <div className="actions">
          {chosen.length > 0 && (
            <>
              <button type="button" className="button" onClick={() => setDeleting(true)}>
                <Trash2 {...ICON} />
                Delete {chosen.length}
              </button>
              <button
                type="button"
                className="button"
                disabled={chosen.length !== 2}
                onClick={() => go(`/compare/${chosen.map((session) => session.id).join('/')}`)}
              >
                {chosen.length === 2 ? 'Compare 2 sessions' : 'Select 2 to compare'}
              </button>
            </>
          )}
          <button type="button" className="button" onClick={() => picker.current?.click()}>
            <Upload {...ICON} />
            Import
          </button>
          <input
            ref={picker}
            type="file"
            accept="application/json,.json"
            hidden
            aria-label="Session file to import"
            onChange={(event) => {
              setImporting(event.target.files?.[0] ?? null);
              event.target.value = '';
            }}
          />
          <a className="button primary" href="#/connect">
            Connect a client
          </a>
        </div>
      </header>

      {usage?.warning && items && items.length > 0 && (
        <div className="notice">
          <p>
            Recordings take up {bytes(usage.usedBytes)}. Agents resend the conversation with every
            request, so long sessions grow fast. Delete the ones you no longer need
            {status.service && (
              <>
                , or <a href="#/connect">keep less from now on</a>
              </>
            )}
          </p>
          {sort !== 'size' && (
            <button type="button" className="button" onClick={() => set({ sort: 'size' })}>
              Show the largest
            </button>
          )}
        </div>
      )}
      {items && (items.length > 0 || filtered) && (
        <div className="filters">
          <label className="search">
            <Search {...ICON} />
            <input
              type="search"
              placeholder="Search prompts, tools, names and tags"
              aria-label="Search sessions"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          <select
            aria-label="Filter by status"
            value={state}
            onChange={(event) => set({ status: event.target.value })}
          >
            {FILTERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {list && list.models.length > 0 && (
            <select
              aria-label="Filter by model"
              value={model}
              onChange={(event) => set({ model: event.target.value })}
            >
              <option value="">All models</option>
              {list.models.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
          <select
            aria-label="Filter by finding"
            value={rule}
            onChange={(event) => set({ rule: event.target.value })}
          >
            <option value="">All findings</option>
            {Object.entries(RULES).map(([id, { label }]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="Sort"
            value={sort}
            onChange={(event) =>
              set({ sort: event.target.value === 'newest' ? '' : event.target.value })
            }
          >
            {SORTS.map((key) => (
              <option key={key} value={key}>
                {SORT_LABELS[key]}
              </option>
            ))}
          </select>
        </div>
      )}
      {list && list.total.sessions > 0 && (
        <p className="list-total">
          <b>{plural(list.total.sessions, 'session')}</b>
          <span>{plural(list.total.requests, 'request')}</span>
          <span>{count(list.total.tokens)} tokens</span>
          <span>{money(list.total.costMicros)} estimated</span>
          {!filtered && usage && <span>{bytes(usage.usedBytes)} on this computer</span>}
          {since && (
            <span>
              Active {until ? 'from' : 'since'} {when(since)}
              {until && ` to ${when(until)}`}
            </span>
          )}
          {filtered && (
            <button type="button" className="link" onClick={() => go('/sessions')}>
              Clear filters
            </button>
          )}
        </p>
      )}

      {error && <Problem error={error} retry={reload} />}
      {items &&
        !items.length &&
        !error &&
        (filtered ? (
          <NoMatches filters={inUse} set={set} />
        ) : (
          <FirstRun status={status}>
            <TapeKey />
          </FirstRun>
        ))}
      {items && items.length > 0 && (
        <table className="sessions">
          <thead>
            <tr>
              <th scope="col">
                <label className="pick">
                  <input
                    type="checkbox"
                    aria-label="Select every session shown"
                    checked={every}
                    ref={(box) => {
                      if (box) box.indeterminate = chosen.length > 0 && !every;
                    }}
                    onChange={() => setSelected(every ? [] : visible.map((session) => session.id))}
                  />
                </label>
              </th>
              <th scope="col" className="shape">
                Shape
              </th>
              <th scope="col">Session</th>
              <th scope="col">Status</th>
              <th scope="col" className="number">
                Requests
              </th>
              <th scope="col" className="number">
                Tokens
              </th>
              <th scope="col" className="number">
                Cost
              </th>
              <th scope="col" className="number">
                Duration
              </th>
              <th scope="col" className="number">
                Started
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((session) => (
              <Row
                key={session.id}
                session={session}
                selected={selected.includes(session.id)}
                sized={sort === 'size'}
                toggle={() => toggle(session.id)}
              />
            ))}
          </tbody>
        </table>
      )}
      {list && list.total.sessions > visible.length && (
        <button
          type="button"
          className="button more"
          onClick={() => set({ limit: String(limit + PAGE) })}
        >
          Show more
        </button>
      )}
      {deleting && (
        <DeleteDialog
          sessions={chosen}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            setSelected([]);
            void reload();
          }}
        />
      )}
      {importing && <ImportDialog file={importing} onClose={() => setImporting(null)} />}
    </div>
  );
}

function Row({
  session,
  selected,
  sized,
  toggle,
}: {
  session: SessionCard;
  selected: boolean;
  sized: boolean;
  toggle: () => void;
}) {
  const title = titleOf(session);
  const { tokens } = session;
  return (
    <tr
      data-selected={selected || undefined}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest('a, input, label'))
          go(`/sessions/${session.id}`);
      }}
    >
      <td className="pick">
        <label>
          <input
            type="checkbox"
            checked={selected}
            onChange={toggle}
            aria-label={`Select ${title}`}
          />
        </label>
      </td>
      <td className="shape">
        <Strip marks={session.strip} />
      </td>
      <td className="name">
        <a href={`#/sessions/${session.id}`}>{title}</a>
        <span className="quiet">
          {sized && `${bytes(session.storedBytes)} · `}
          {session.client && `${clientName(session.client)} · `}
          {session.model ?? session.provider}
          {session.tags.map((tag) => (
            <span className="tag" key={tag}>
              {tag}
            </span>
          ))}
          {session.findings > 0 && (
            <a
              className="finding-count"
              data-severity={session.severity}
              href={`#/sessions/${session.id}/findings`}
            >
              {plural(session.findings, 'finding')}
            </a>
          )}
        </span>
      </td>
      <td>
        <State state={session.state} />
      </td>
      <td className="number" data-label="Requests">
        {session.requestCount}
        {session.errorCount > 0 && <span className="bad">, {session.errorCount} failed</span>}
      </td>
      <td className="number" data-label="Tokens">
        {tokens ? count(tokens.input + tokens.output) : NONE}
      </td>
      <td className="number" data-label="Cost">
        {money(session.costMicros)}
      </td>
      <td className="number" data-label="Duration">
        {duration(session.durationMs)}
      </td>
      <td className="number quiet">{when(session.createdAt)}</td>
    </tr>
  );
}

/** Every filter in use, each with a way to drop only that one. */
function NoMatches({
  filters,
  set,
}: {
  filters: Array<[string, string]>;
  set: (changes: Record<string, string>) => void;
}) {
  return (
    <Empty title="No sessions match" art="search">
      <p>
        {filters.length > 1
          ? 'No session fits all of these. Remove one to look wider'
          : 'No session fits this. Remove it to see the others'}
      </p>
      <div className="dropped">
        {filters.map(([name, label]) => (
          <button
            key={name}
            type="button"
            className="tag"
            aria-label={`Remove ${label}`}
            onClick={() => set({ [name]: '' })}
          >
            {label}
            <X size={14} />
          </button>
        ))}
      </div>
      <button type="button" className="button" onClick={() => go('/sessions')}>
        Clear filters
      </button>
    </Empty>
  );
}

function DeleteDialog({
  sessions,
  onClose,
  onDeleted,
}: {
  sessions: SessionCard[];
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const finished = sessions.filter((session) => !isLive(session.state));
  const live = sessions.length - finished.length;
  const size = finished.reduce((sum, session) => sum + session.storedBytes, 0);
  const requests = finished.reduce((sum, session) => sum + session.requestCount, 0);
  async function remove() {
    setBusy(true);
    try {
      await send('POST', '/sessions/delete', { sessionIds: finished.map((session) => session.id) });
      onDeleted();
    } catch (reason) {
      setError(reason as Error);
      setBusy(false);
    }
  }
  return (
    <Dialog title={`Delete ${plural(finished.length, 'session')}?`} onClose={onClose}>
      <p>
        {plural(finished.length, 'session')} and {plural(requests, 'request')} will be removed from
        this computer{size > 0 && `, about ${bytes(size)}`}. This cannot be undone.
        {live > 0 && ` ${plural(live, 'session')} still recording will be kept.`}
      </p>
      {error && <Problem error={error} />}
      <footer>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button danger"
          disabled={busy || !finished.length}
          onClick={() => void remove()}
        >
          Delete {plural(finished.length, 'session')}
        </button>
      </footer>
    </Dialog>
  );
}

function ImportDialog({ file, onClose }: { file: File; onClose: () => void }) {
  const [parsed, setParsed] = useState<{ exchange: unknown; preview: ImportPreview }>();
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const exchange = await file.text().then((text) => {
          try {
            return JSON.parse(text);
          } catch {
            throw new Error('This file is not JSON');
          }
        });
        const preview = await send<ImportPreview>('POST', '/imports/preview', exchange);
        if (current) setParsed({ exchange, preview });
      } catch (reason) {
        if (current) setError(reason as Error);
      }
    })();
    return () => void (current = false);
  }, [file]);

  async function commit() {
    if (!parsed) return;
    setBusy(true);
    try {
      const { sessionId } = await api<{ sessionId: string }>('/imports', {
        method: 'POST',
        body: JSON.stringify({ exchange: parsed.exchange, previewHash: parsed.preview.hash }),
      });
      onClose();
      go(`/sessions/${sessionId}`);
    } catch (reason) {
      setError(reason as Error);
      setBusy(false);
    }
  }

  const summary = parsed?.preview.summary;
  return (
    <Dialog title="Import a session" onClose={onClose}>
      {error ? (
        <Problem error={error} />
      ) : summary ? (
        <>
          <p className="import-name">{summary.name}</p>
          <p className="quiet">
            {[
              plural(summary.requestCount, 'request'),
              plural(summary.diagnosticCount, 'finding'),
              summary.contentBlockCount
                ? 'includes prompts and responses'
                : 'no prompts or responses',
              bytes(parsed.preview.bytes),
            ].join(', ')}
          </p>
          {parsed.preview.existing && (
            <p className="notice">
              This session is already here as {titleOf(parsed.preview.existing)}. Importing adds
              another copy
            </p>
          )}
        </>
      ) : (
        <p className="quiet">Checking {file.name}</p>
      )}
      <footer>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button primary"
          disabled={!parsed || busy}
          onClick={commit}
        >
          {parsed?.preview.existing ? 'Import a copy' : 'Import session'}
        </button>
      </footer>
    </Dialog>
  );
}
