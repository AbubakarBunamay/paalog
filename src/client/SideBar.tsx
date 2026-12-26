import {
  ChartColumn,
  GitCompare,
  List,
  type LucideIcon,
  Moon,
  Plug,
  Search,
  Sun,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Overview, SessionCard, SessionList, Status, StorageUsage } from './api';
import type { ServiceState } from '../shared/contracts';
import { Wordmark } from './brand';
import { Strip } from './charts';
import { bytes, isLive, money, NONE, plural, titleOf, when } from './format';
import { go, useApi, useConnected, useHeld, useRoute } from './hooks';
import { applyTheme, currentTheme } from './theme';
import { ICON } from './ui';

const PAGES: ReadonlyArray<readonly [string, string, LucideIcon]> = [
  ['', 'Overview', ChartColumn],
  ['sessions', 'Sessions', List],
  ['compare', 'Compare', GitCompare],
  ['connect', 'Connect', Plug],
];

/** The recorder itself: nameplate, readout, keys, and the tape of what it recorded. */
export function SideBar({ status }: { status?: Status }) {
  const [page = '', id] = useRoute();
  const [searching, setSearching] = useState(false);
  const known = PAGES.some(([path]) => path === page) ? page : '';
  useEffect(() => {
    if (!status) return;
    const open = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      // Another dialog may hold an unsaved edit.
      if (!document.querySelector('dialog[open]')) setSearching(true);
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, [status]);
  return (
    <div className="sidebar">
      <a className="brand" href="#/" aria-label="PaaLog, overview">
        <Wordmark />
      </a>
      {status && (
        <>
          <Readout status={status} />
          <nav className="pages" aria-label="Main">
            {PAGES.map(([path, label, Icon]) => (
              <a
                key={path}
                href={`#/${path}`}
                aria-current={
                  known === path ? (path === 'sessions' && id ? true : 'page') : undefined
                }
              >
                <Icon {...ICON} />
                {label}
              </a>
            ))}
          </nav>
          <button
            type="button"
            className="find"
            aria-label="Find a session"
            onClick={() => setSearching(true)}
          >
            <Search {...ICON} />
            <span>Find a session</span>
            <kbd>{/Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          <Tape current={page === 'sessions' ? id : undefined} />
        </>
      )}
      <ThemeButton />
      {searching && <Finder onClose={() => setSearching(false)} />}
    </div>
  );
}

/** What an always-on PaaLog is doing. */
function Listening({ service }: { service: ServiceState }) {
  const connected = service.clients.some((client) => client.connected);
  const [state, label] =
    service.keep === 'nothing'
      ? ['off', 'Paused']
      : service.live
        ? ['live', `Recording ${plural(service.live, 'session')}`]
        : connected
          ? ['completed', 'Listening']
          : ['off', 'No client connected'];
  return (
    <a
      href={
        service.live && service.keep !== 'nothing' ? '#/sessions?status=streaming' : '#/connect'
      }
      className="state"
      data-state={state}
    >
      {label}
    </a>
  );
}

/** What the recorder is doing, and the last 24 hours at a glance. */
function Readout({ status }: { status: Status }) {
  const connected = useConnected();
  const { data } = useApi<Overview>('/overview?range=24h', 'all');
  const { data: usage } = useApi<StorageUsage>('/storage', 'all');
  const hours = data?.buckets.map((bucket) => ({
    requests: bucket.models.reduce((sum, cell) => sum + cell.requests, 0),
    failed: bucket.models.some((cell) => cell.failed > 0),
  }));
  const most = Math.max(1, ...(hours ?? []).map((hour) => hour.requests));
  return (
    <div className="readout-panel">
      {!connected ? (
        <span className="state" data-state="failed" role="status">
          Disconnected
        </span>
      ) : status.capture ? (
        <a href={`#/sessions/${status.capture.sessionId}`} className="state" data-state="live">
          Recording
        </a>
      ) : status.service ? (
        <Listening service={status.service} />
      ) : (
        <span className="state" data-state="off">
          {status.mode === 'demo' ? 'Sample data' : 'Not recording'}
        </span>
      )}
      <div className="last-day">
        <p>
          <b>{data ? (data.totals.priced ? money(data.totals.costMicros) : NONE) : ' '}</b>
          <span>{data ? plural(data.totals.requests, 'request') : ' '}</span>
        </p>
        <div className="hours" aria-hidden="true">
          {(hours ?? Array.from({ length: 24 }, () => null)).map((hour, index) => (
            <i
              key={index}
              data-failed={hour?.failed || undefined}
              data-on={(hour && hour.requests > 0) || undefined}
              style={
                hour?.requests
                  ? { height: `${Math.max(16, (hour.requests / most) * 100)}%` }
                  : undefined
              }
            />
          ))}
        </div>
        <p>Last 24 hours</p>
      </div>
      {usage?.warning && (
        <a className="storage-full" href="#/sessions?sort=size">
          Recordings take up {bytes(usage.usedBytes)}
        </a>
      )}
    </div>
  );
}

const dayOf = (session: SessionCard) => {
  const date = new Date(session.createdAt);
  const days = Math.round(
    (new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000,
  );
  return days <= 0
    ? 'Today'
    : days === 1
      ? 'Yesterday'
      : date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
};

/** Recent sessions as one tape, newest first, each with its own trace. */
function Tape({ current }: { current?: string }) {
  const { data } = useApi<SessionList>('/sessions?limit=16', 'all');
  if (!data) return null;
  if (!data.items.length)
    return (
      <div className="tape unrecorded">
        <i />
        <i />
        <i />
        <p>Your sessions line up here</p>
      </div>
    );
  return (
    <nav className="tape" aria-label="Recent sessions">
      {[...Map.groupBy(data.items, dayOf)].map(([day, sessions]) => (
        <section key={day}>
          <h2>{day}</h2>
          {sessions.map((session) => (
            <a
              key={session.id}
              href={`#/sessions/${session.id}`}
              aria-current={session.id === current ? 'page' : undefined}
              data-state={isLive(session.state) ? 'live' : session.state}
              title={`${titleOf(session)}, ${when(session.createdAt)}`}
            >
              <span className="title">{titleOf(session)}</span>
              <Strip marks={session.strip} />
              <span className="clock">
                {new Date(session.createdAt).toLocaleTimeString([], {
                  hour: 'numeric',
                  minute: '2-digit',
                })}
              </span>
            </a>
          ))}
        </section>
      ))}
    </nav>
  );
}

function ThemeButton() {
  const [theme, setTheme] = useState(currentTheme);
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      className="theme"
      aria-label={`Use ${next} theme`}
      onClick={() => {
        applyTheme(next);
        setTheme(next);
      }}
    >
      {theme === 'dark' ? <Sun {...ICON} /> : <Moon {...ICON} />}
      <span>{next === 'dark' ? 'Dark theme' : 'Light theme'}</span>
    </button>
  );
}

/** Jump to any session by its name, tag, prompt or tool without leaving the keyboard. */
function Finder({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 120);
    return () => clearTimeout(timer);
  }, [text]);
  const { data } = useApi<SessionList>(`/sessions?limit=8&q=${encodeURIComponent(query)}`);
  const list = useHeld(data);
  const items = list?.items ?? [];
  const more = list && list.total.sessions > items.length && query;
  const at = Math.min(active, items.length - 1);
  const leave = (path: string) => {
    dialog.current?.close();
    go(path);
  };
  // Enter can come before the results do. It waits for them, so it never opens an older match.
  const [entered, setEntered] = useState(false);
  const ready = data !== undefined && text.trim() === query;
  const chosen = items[at]?.id;
  useEffect(() => {
    if (!entered || !ready) return;
    setEntered(false);
    if (chosen) leave(`/sessions/${chosen}`);
  }, [entered, ready, chosen]);
  return (
    <dialog
      ref={dialog}
      className="finder"
      aria-label="Find a session"
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && dialog.current.close()}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setEntered(true);
        }}
      >
        <Search {...ICON} />
        <input
          autoFocus
          value={text}
          role="combobox"
          aria-label="Find a session"
          aria-expanded={items.length > 0}
          aria-controls="finder-results"
          aria-activedescendant={items[at] ? `found-${items[at].id}` : undefined}
          placeholder="Name, tag, prompt or tool"
          onChange={(event) => {
            setText(event.target.value);
            setEntered(false);
            setActive(0);
          }}
          onKeyDown={(event) => {
            const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
            if (!step || !items.length) return;
            event.preventDefault();
            setActive((at + step + items.length) % items.length);
          }}
        />
        <kbd>Esc</kbd>
      </form>
      {list && !items.length ? (
        <p className="quiet">{text.trim() ? 'No session matches' : 'No sessions yet'}</p>
      ) : (
        <ul id="finder-results" role="listbox" aria-label="Sessions">
          {items.map((session, index) => (
            <li
              key={session.id}
              id={`found-${session.id}`}
              role="option"
              aria-selected={index === at}
              onMouseMove={() => setActive(index)}
              onClick={() => leave(`/sessions/${session.id}`)}
            >
              <Strip marks={session.strip} />
              <span>
                <b>{titleOf(session)}</b>
                <small className="quiet">
                  {session.model ?? session.provider}, {when(session.createdAt)}
                </small>
              </span>
              <span className="mono">{money(session.costMicros)}</span>
            </li>
          ))}
        </ul>
      )}
      {more && (
        <button
          type="button"
          className="link"
          onClick={() => leave(`/sessions?q=${encodeURIComponent(query)}`)}
        >
          All {plural(list.total.sessions, 'match', 'matches')}
        </button>
      )}
    </dialog>
  );
}
