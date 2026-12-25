import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './api';

// ---------------------------------------------------------------- routing

const onHash = (notify: () => void) => {
  window.addEventListener('hashchange', notify);
  return () => window.removeEventListener('hashchange', notify);
};
const useHash = () => useSyncExternalStore(onHash, () => location.hash);
/** Path segments after `#/`. */
export function useRoute(): string[] {
  const [path] = useHash().split('?');
  return path.replace(/^#\/?/, '').split('/').filter(Boolean).map(decode);
}
/** What follows `?` in the route, such as the filters of the session list. */
export const useQuery = () => useHash().split('?').slice(1).join('?');
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment; // A mistyped link, such as a lone %
  }
}
/** Stepping through a list replaces the entry, so Back leaves the list instead of retracing it. */
export function go(path: string, { replace = false } = {}): void {
  if (!replace) return void (location.hash = path);
  // location.replace() finishes later, which drops steps while an arrow key is held down.
  history.replaceState(history.state, '', `#${path}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** What is a page of its own, as opposed to a choice made within one. */
const pageOf = () => {
  const parts = location.hash.split('?')[0].split('/').filter(Boolean).slice(1);
  return parts[0] === 'sessions' ? parts.slice(0, 3).join('/') : (parts[0] ?? '');
};
/** How long to wait for a page to load far enough to scroll back into it. */
const RETURN_MS = 2000;
/** Opens a page at its top. Back and Forward return to where the reader was. */
export function keepPlaces(): () => void {
  // The browser would scroll before the page has loaded, while it is still short.
  history.scrollRestoration = 'manual';
  const places = new Map<string, number>();
  let page = pageOf();
  let entry = '';
  let returning = false;
  const enter = () => {
    entry = history.state?.entry ?? String(Math.random());
    history.replaceState({ entry }, '');
  };
  const returnTo = (place: number) => {
    const until = performance.now() + RETURN_MS;
    const from = entry;
    returning = true;
    const step = () => {
      if (!returning || entry !== from) return;
      window.scrollTo(0, place);
      if (Math.abs(window.scrollY - place) > 1 && performance.now() < until)
        requestAnimationFrame(step);
      else returning = false;
    };
    requestAnimationFrame(step);
  };
  const moved = () => {
    const next = pageOf();
    // The entry was only replaced, as when stepping through a list.
    if (history.state?.entry === entry) return void (page = next);
    const place = places.get(history.state?.entry);
    returning = false;
    enter();
    if (place !== undefined) returnTo(place);
    else if (next !== page) window.scrollTo(0, 0);
    page = next;
  };
  const scrolled = () => {
    if (!returning) places.set(entry, window.scrollY);
  };
  // Whoever starts scrolling or typing decides from there on.
  const taken = () => (returning = false);
  const inputs = ['wheel', 'touchstart', 'keydown', 'pointerdown'];
  enter();
  scrolled();
  window.addEventListener('hashchange', moved);
  window.addEventListener('scroll', scrolled, { passive: true });
  for (const input of inputs) window.addEventListener(input, taken, { passive: true });
  return () => {
    window.removeEventListener('hashchange', moved);
    window.removeEventListener('scroll', scrolled);
    for (const input of inputs) window.removeEventListener(input, taken);
  };
}

const drafts = new Map<string, string>();
/** Text someone is writing. It outlives the page, so following a link does not lose it. */
export function useDraft(key: string): [string | null, (text: string | null) => void] {
  const [, redraw] = useState(0);
  const write = (text: string | null) => {
    if (text === null) drafts.delete(key);
    else drafts.set(key, text);
    redraw((times) => times + 1);
  };
  return [drafts.get(key) ?? null, write];
}

// ---------------------------------------------------------------- live updates

type Listener = (sessionId: string | null) => void;
const listeners = new Set<Listener>();
const connectionListeners = new Set<() => void>();
let connected = true;

function setConnected(next: boolean): void {
  if (connected === next) return;
  connected = next;
  for (const notify of connectionListeners) notify();
}

/**
 * Browsers allow six connections per host and an event stream holds one for as long as it is open,
 * so hidden tabs let go of theirs and catch up when they are shown again.
 */
export function connectEvents(): () => void {
  let source: EventSource | null = null;
  let missed = false;
  const announce = (sessionId: string | null) => {
    for (const listener of listeners) listener(sessionId);
  };
  const close = () => {
    source?.close();
    source = null;
  };
  const sync = () => {
    if (document.hidden) {
      missed = true;
      return close();
    }
    if (source) return;
    source = new EventSource('/api/v1/events');
    source.addEventListener('ready', () => {
      if (missed) announce(null);
      missed = false;
      setConnected(true);
    });
    source.addEventListener('change', (event) => announce(JSON.parse(event.data).sessionId));
    source.addEventListener('resync', () => announce(null));
    source.addEventListener('error', () => {
      missed = true;
      setConnected(false);
    });
  };
  sync();
  document.addEventListener('visibilitychange', sync);
  return () => {
    document.removeEventListener('visibilitychange', sync);
    close();
  };
}

export const useConnected = () =>
  useSyncExternalStore(
    (notify) => {
      connectionListeners.add(notify);
      return () => connectionListeners.delete(notify);
    },
    () => connected,
  );

const REFRESH_MS = 300;

/** Fetches `path`, and again whenever the session it depends on changes. Null skips the fetch. */
export function useApi<T>(path: string | null, watch: string | 'all' | null = null) {
  const [state, setState] = useState<{ path: string | null; data?: T; error?: Error }>({
    path: null,
  });
  const latest = useRef(0);
  const reload = useCallback(async () => {
    if (!path) return;
    const ticket = ++latest.current;
    try {
      const data = await api<T>(path);
      if (ticket === latest.current) setState({ path, data });
    } catch (error) {
      if (ticket === latest.current)
        setState((before) => ({
          path,
          data: before.path === path ? before.data : undefined,
          error: error as Error,
        }));
    }
  }, [path]);

  useEffect(() => {
    void reload();
    return () => void latest.current++;
  }, [reload]);

  useEffect(() => {
    if (!watch) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listener: Listener = (sessionId) => {
      if (watch !== 'all' && sessionId !== null && sessionId !== watch) return;
      timer ??= setTimeout(() => {
        timer = undefined;
        void reload();
      }, REFRESH_MS);
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      clearTimeout(timer);
    };
  }, [watch, reload]);

  const current = state.path === path;
  return {
    data: current ? state.data : undefined,
    error: current ? state.error : undefined,
    reload,
  };
}

/** The last value that loaded, so a page does not blank out while the next one is on its way. */
export function useHeld<T>(data: T | undefined): T | undefined {
  const held = useRef(data);
  if (data !== undefined) held.current = data;
  return held.current;
}

export function useTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · PaaLog`;
  }, [title]);
}
