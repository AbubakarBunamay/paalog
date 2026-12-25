import { useEffect, useState } from 'react';
import { LOCKED, type Status, unlock } from './api';
import { Empty } from './Blank';
import { connectEvents, keepPlaces, useApi, useConnected, useRoute } from './hooks';
import { ComparePage } from './pages/Compare';
import { ConnectPage } from './pages/Connect';
import { SessionPage } from './pages/Session';
import { OverviewPage } from './pages/Overview';
import { SessionsPage } from './pages/Sessions';
import { SideBar } from './SideBar';
import { Command } from './ui';

export default function App() {
  const [locked, setLocked] = useState(false);
  const status = useApi<Status>('/status', 'all');
  const ready = Boolean(status.data);
  useEffect(() => {
    const lock = () => setLocked(true);
    window.addEventListener(LOCKED, lock);
    return () => window.removeEventListener(LOCKED, lock);
  }, []);
  useEffect(() => {
    // Pasting a new link into an open tab changes only the hash, so nothing reloads by itself.
    const relink = () => {
      if (location.hash.includes('paalog_token=')) void unlock().then(() => location.reload());
    };
    window.addEventListener('hashchange', relink);
    return () => window.removeEventListener('hashchange', relink);
  }, []);
  useEffect(() => (ready ? connectEvents() : undefined), [ready]);
  useEffect(keepPlaces, []);
  const { reload } = status;
  const always = status.data?.mode === 'always' && !locked;
  useEffect(() => {
    if (!always) return;
    // Clients are also connected from a terminal, which this page hears nothing about.
    const timer = setInterval(() => !document.hidden && void reload(), 3000);
    return () => clearInterval(timer);
  }, [always, reload]);

  return (
    <>
      <a className="skip" href="#main" onClick={skipToMain}>
        Skip to content
      </a>
      <div className="shell">
        <SideBar status={locked ? undefined : status.data} />
        <main id="main" tabIndex={-1}>
          {locked ? (
            <Locked />
          ) : status.data ? (
            <>
              <Stopped always={status.data.mode === 'always'} />
              <Page status={status.data} reload={status.reload} />
            </>
          ) : status.error ? (
            <Empty title="PaaLog is not running" art="ended" page>
              <p>
                Your recordings are saved. Start PaaLog from your terminal, then open the link it
                prints
              </p>
              <Command>paalog open</Command>
            </Empty>
          ) : null}
        </main>
      </div>
    </>
  );
}

function skipToMain(event: React.MouseEvent) {
  // The hash holds the route, so move focus without changing it.
  event.preventDefault();
  document.getElementById('main')?.focus();
}

function Page({ status, reload }: { status: Status; reload: () => Promise<void> }) {
  const [page, id, ...rest] = useRoute();
  if (page === 'sessions' && id)
    return <SessionPage key={id} id={id} rest={rest} status={status} />;
  if (page === 'sessions') return <SessionsPage status={status} />;
  if (page === 'compare') return <ComparePage left={id} right={rest[0]} />;
  if (page === 'connect') return <ConnectPage status={status} reload={reload} />;
  return <OverviewPage status={status} />;
}

/** Shown once a lost connection is more than a hiccup. */
function Stopped({ always }: { always: boolean }) {
  const connected = useConnected();
  const [page, id] = useRoute();
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (connected) return;
    const timer = setTimeout(() => setLate(true), 1500);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [connected]);
  if (!late) return null;
  const command = always
    ? 'paalog start'
    : page === 'sessions' && id
      ? `paalog open ${id.slice(0, 12)}`
      : 'paalog open';
  return (
    <div className="stopped" role="status">
      <p>
        PaaLog has stopped, so this page no longer updates. Your recordings are saved. Reopen them
        with
      </p>
      <Command>{command}</Command>
    </div>
  );
}

function Locked() {
  return (
    <Empty title="This tab is locked" art="shut" page>
      <p>
        PaaLog opens only through the link in your terminal, so other people and pages on this
        computer cannot read your sessions. Open that link again, or print a new one
      </p>
      <Command>paalog open</Command>
    </Empty>
  );
}
