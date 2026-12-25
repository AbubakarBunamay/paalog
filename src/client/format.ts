import type { Session } from './api';

import { duration } from '../shared/format';

export * from '../shared/format';

export function when(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return `Today, ${time}`;
  return `${date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })}, ${time}`;
}

export const titleOf = (session: Pick<Session, 'title' | 'name'>) => session.title || session.name;

export const isLive = (state: string) => state === 'pending' || state === 'streaming';

export function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** How far into a session something started. */
export function into(start: string, at: string): string {
  const ms = Date.parse(at) - Date.parse(start);
  return ms > 0 ? `${duration(ms)} in` : 'At the start';
}
