import type { Request } from './contracts.js';

export type FlightRequest = Pick<
  Request,
  | 'sequence'
  | 'startedAt'
  | 'durationMs'
  | 'firstContentMs'
  | 'requestBytes'
  | 'usage'
  | 'lifecycle'
  | 'statusCode'
>;
export type FlightMark<T> = { request: T; start: number; first: number; end: number; size: number };
export type FlightPlan<T> = {
  marks: Array<FlightMark<T>>;
  breaks: Array<{ at: number; ms: number }>;
  byTokens: boolean;
  total: number;
  peak: number;
};

export const failed = (request: Pick<Request, 'lifecycle' | 'statusCode'>) =>
  request.lifecycle === 'failed' ||
  request.lifecycle === 'interrupted' ||
  (request.statusCode ?? 0) >= 400;

/**
 * A session as a flight profile: time runs left to right and height is context size. Long idle gaps
 * are shortened, so an overnight pause does not flatten the work around it.
 */
export function layoutFlight<T extends FlightRequest>(
  requests: T[],
  now = Date.now(),
): FlightPlan<T> {
  const items = requests
    .map((request) => {
      const start = Date.parse(request.startedAt);
      const live = request.lifecycle === 'pending' || request.lifecycle === 'streaming';
      return { request, start, ms: request.durationMs ?? (live ? Math.max(0, now - start) : 0) };
    })
    .sort((a, b) => a.start - b.start);
  const busy = items.reduce((sum, item) => sum + item.ms, 0);
  const longestGap = Math.max(1000, busy / 8);
  const byTokens = requests.some((request) => request.usage?.input != null);
  const marks: Array<FlightMark<T>> = [];
  const breaks: FlightPlan<T>['breaks'] = [];
  let clock = items[0]?.start ?? 0;
  let removed = clock;
  for (const { request, start, ms } of items) {
    const gap = start - clock;
    if (gap > longestGap) {
      breaks.push({ at: clock - removed + longestGap / 2, ms: gap });
      removed += gap - longestGap;
    }
    const from = start - removed;
    marks.push({
      request,
      start: from,
      end: from + ms,
      first: from + Math.min(request.firstContentMs ?? ms, ms),
      size: byTokens ? (request.usage?.input ?? 0) : request.requestBytes,
    });
    clock = Math.max(clock, start + ms);
  }
  return {
    marks,
    breaks,
    byTokens,
    total: Math.max(1, clock - removed),
    peak: Math.max(1, ...marks.map((mark) => mark.size)),
  };
}

export const STRIP_WIDTH = 60;
/** `[column, columns wide, height out of 100, 1 when failed]` */
export type StripMark = [at: number, width: number, height: number, failed: 0 | 1];
/** The same profile at thumbnail size. Requests that share a column keep the tallest. */
export function flightStrip(requests: FlightRequest[], now?: number): StripMark[] {
  const plan = layoutFlight(requests, now);
  const columns = new Map<number, StripMark>();
  for (const { request, start, end, size } of plan.marks) {
    const at = Math.min(STRIP_WIDTH - 1, Math.floor((start / plan.total) * STRIP_WIDTH));
    const until = Math.min(STRIP_WIDTH, Math.ceil((end / plan.total) * STRIP_WIDTH));
    const mark: StripMark = [
      at,
      Math.max(1, until - at),
      Math.max(6, Math.round((size / plan.peak) * 100)),
      failed(request) ? 1 : 0,
    ];
    const before = columns.get(at);
    if (!before) columns.set(at, mark);
    else
      columns.set(at, [
        at,
        Math.max(before[1], mark[1]),
        Math.max(before[2], mark[2]),
        before[3] || mark[3],
      ]);
  }
  const strip = [...columns.values()].sort((a, b) => a[0] - b[0]);
  // At this size an overlap would only blur two bars into one.
  return strip.map(([at, width, ...rest], index) => [
    at,
    Math.min(width, (strip[index + 1]?.[0] ?? STRIP_WIDTH) - at),
    ...rest,
  ]);
}
