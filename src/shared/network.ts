import type { Request, Session } from './contracts.js';

/** Where an address is, as far as the address itself can tell. */
export type Place = 'This computer' | 'Your network' | 'Internet';

/** Takes a host name or an IP address, with or without a port. */
export function placeOf(address: string): Place {
  const host = (/^\[(.*)\]/.exec(address)?.[1] ?? address.replace(/:\d+$/, '')).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return 'This computer';
  if (/^127(\.\d+){3}$/.test(host)) return 'This computer';
  if (/^(10|192\.168|169\.254|172\.(1[6-9]|2\d|3[01]))\.[\d.]+$/.test(host)) return 'Your network';
  // Unique local and link-local addresses. The colon keeps names such as fdic.gov out.
  if (/^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)) return 'Your network';
  if (/\.(local|lan|internal|home\.arpa)$/.test(host)) return 'Your network';
  return 'Internet';
}

type Sent = Pick<Request, 'route' | 'network' | 'lifecycle'>;

/** The address a request went to. Older recordings kept only the host, so they have no scheme. */
export const urlOf = (request: Sent, session: Pick<Session, 'provider'>) =>
  `${request.network?.origin ?? session.provider}${request.route}`;

export const hostOf = (request: Sent, session: Pick<Session, 'provider'>) =>
  request.network?.origin.replace(/^\w+:\/\//, '') ?? session.provider;

/** Prefers the IP that answered, because a name can point anywhere. */
export const placeOfRequest = (request: Sent, session: Pick<Session, 'provider'>) =>
  placeOf(request.network?.server ?? hostOf(request, session));

export type Destination<T> = { url: string; methods: string[]; requests: T[] };

/** Requests grouped by the address they went to, busiest first. */
export function destinations<T extends Sent & Pick<Request, 'method'>>(
  requests: T[],
  session: Pick<Session, 'provider'>,
): Array<Destination<T>> {
  const groups = new Map<string, Destination<T>>();
  for (const request of requests) {
    const url = urlOf(request, session);
    const group = groups.get(url) ?? { url, methods: [], requests: [] };
    if (!group.methods.includes(request.method)) group.methods.push(request.method);
    group.requests.push(request);
    groups.set(url, group);
  }
  return [...groups.values()].toSorted((a, b) => b.requests.length - a.requests.length);
}

/** Splits a request into making the connection, waiting for the answer and receiving it. */
export function phases(
  request: Pick<Request, 'network' | 'firstContentMs' | 'durationMs'>,
): { connecting: number; waiting: number; receiving: number } | null {
  const { durationMs, firstContentMs, network } = request;
  if (durationMs === null) return null;
  const first = Math.min(firstContentMs ?? durationMs, durationMs);
  const connecting = Math.min(network?.connectMs ?? 0, first);
  return { connecting, waiting: first - connecting, receiving: durationMs - first };
}
