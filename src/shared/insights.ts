import type { Request, Session, ToolCall, Usage } from './contracts.js';
import type { StripMark } from './flight.js';
import { splitInjected, type RequestView } from './conversation.js';

/**
 * Arithmetic behind the overview, session summary and comparison. Pure functions, so the server and
 * the dashboard cannot disagree about a number.
 */

/** Micro-dollars by what they paid for. `saved` is what caching took off the uncached price. */
export type CostParts = {
  fresh: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  saved: number;
};
export const COST_PARTS = ['fresh', 'cacheRead', 'cacheWrite', 'output'] as const;
export const noCost = (): CostParts => ({
  fresh: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  saved: 0,
});
export function addCost(sum: CostParts, parts: CostParts | null | undefined): CostParts {
  if (parts) for (const key of [...COST_PARTS, 'saved'] as const) sum[key] += parts[key];
  return sum;
}

export type TokenParts = { fresh: number; cacheRead: number; cacheWrite: number; output: number };
export function tokenParts(usages: Array<Usage | null>): TokenParts {
  const sum = { fresh: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const usage of usages) {
    const read = usage?.cacheRead ?? 0;
    const write = (usage?.cacheWrite ?? 0) + (usage?.cacheWriteLong ?? 0);
    sum.fresh += Math.max((usage?.input ?? 0) - read - write, 0);
    sum.cacheRead += read;
    sum.cacheWrite += write;
    sum.output += usage?.output ?? 0;
  }
  return sum;
}

/** Nearest-rank percentile, so the answer is always a value that happened. */
export function percentile(values: number[], share: number): number | null {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)];
}

type Timed = Pick<Request, 'startedAt' | 'durationMs' | 'firstContentMs' | 'lifecycle'>;
const isOpen = (request: Timed) =>
  request.lifecycle === 'pending' || request.lifecycle === 'streaming';
const lengthOf = (request: Timed, now: number) =>
  request.durationMs ?? (isOpen(request) ? Math.max(0, now - Date.parse(request.startedAt)) : 0);

export type TimeSplit = { waiting: number; responding: number; between: number };
/**
 * Where the wall time went. Requests can overlap, so each moment counts once: responding if any
 * response is arriving, else waiting if any request is open, else between requests.
 */
export function splitTime(requests: Timed[], now = Date.now()): TimeSplit {
  const edges: Array<[at: number, waiting: number, responding: number]> = [];
  for (const request of requests) {
    const start = Date.parse(request.startedAt);
    const length = lengthOf(request, now);
    const first = start + Math.min(request.firstContentMs ?? length, length);
    edges.push([start, 1, 0], [first, -1, 1], [start + length, 0, -1]);
  }
  edges.sort((a, b) => a[0] - b[0]);
  const split = { waiting: 0, responding: 0, between: 0 };
  let [waiting, responding] = [0, 0];
  edges.forEach(([at, wait, respond], index) => {
    if (index)
      split[responding > 0 ? 'responding' : waiting > 0 ? 'waiting' : 'between'] +=
        at - edges[index - 1][0];
    waiting += wait;
    responding += respond;
  });
  return split;
}

export type ToolStat = { name: string; calls: number; errors: number; resultBytes: number };
/** Calls by tool, busiest first. */
export function toolStats(
  calls: Array<Pick<ToolCall, 'name' | 'isError' | 'resultBytes'>>,
): ToolStat[] {
  const byName = new Map<string, ToolStat>();
  for (const call of calls) {
    const stat = byName.get(call.name) ?? {
      name: call.name,
      calls: 0,
      errors: 0,
      resultBytes: 0,
    };
    stat.calls += 1;
    stat.errors += call.isError ? 1 : 0;
    stat.resultBytes += call.resultBytes ?? 0;
    byName.set(call.name, stat);
  }
  return [...byName.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

export const CONTEXT_PARTS = ['system', 'tools', 'user', 'model', 'results'] as const;
export type Composition = Record<(typeof CONTEXT_PARTS)[number], number>;
/** What a request's context is made of, in characters. Providers do not report tokens by part. */
export function composition(view: RequestView): Composition {
  const sum: Composition = {
    system: view.system?.length ?? 0,
    tools: view.tools.reduce((total, tool) => total + tool.bytes, 0),
    user: 0,
    model: 0,
    results: 0,
  };
  for (const turn of view.turns)
    for (const part of turn.parts) {
      const size = part.text.length + (part.name?.length ?? 0);
      if (part.kind === 'tool_result') sum.results += size;
      else if (turn.role === 'assistant') sum.model += size;
      else if (turn.role === 'user') {
        const injected = splitInjected(part.text).injected.reduce((n, text) => n + text.length, 0);
        // Context the client adds travels as a user message, but nobody typed it.
        sum.system += injected;
        sum.user += size - injected;
      } else sum.system += size;
    }
  return sum;
}

/** What people typed, oldest first, without what their client wrapped around it. */
export function prompts(view: RequestView): string[] {
  return view.turns
    .filter((turn) => turn.role === 'user')
    .map((turn) =>
      turn.parts
        .filter((part) => part.kind === 'text')
        .map((part) => splitInjected(part.text).rest.trim())
        .filter((text) => text && !text.startsWith('<'))
        .join('\n\n'),
    )
    .filter(Boolean);
}

export type Severity = 'info' | 'warning' | 'critical';
const RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };
export const worst = (a: Severity | null, b: Severity | null): Severity | null =>
  !a ? b : !b ? a : RANK[a] >= RANK[b] ? a : b;
export const bySeverity = (a: { severity: Severity }, b: { severity: Severity }) =>
  RANK[b.severity] - RANK[a.severity];

/** A name for each rule across sessions, and what to try when it appears. */
export const RULES: Record<string, { label: string; advice: string }> = {
  'repeated-request-failure/v1': {
    label: 'Requests failing the same way',
    advice: 'Open one of them to read the error, then fix the cause before the client tries again.',
  },
  'repeated-tool-call/v1': {
    label: 'Same tool call repeated',
    advice:
      'Check whether the result was unclear or cut short. Asking the agent to keep notes on what it has read often stops this.',
  },
  'repeated-large-context/v1': {
    label: 'Large result sent again and again',
    advice:
      'Have the tool return less, such as the last 50 lines of a log, or start a new session once the result has been used.',
  },
  'large-tool-result/v1': {
    label: 'Large tool result',
    advice: 'If the agent needs only part of it, filter or cut the output before returning it.',
  },
  'tool-error/v1': {
    label: 'Tool calls that returned an error',
    advice:
      'Compare the arguments with what the tool expects. A clearer description or error message helps the model recover.',
  },
  'context-growth/v1': {
    label: 'Context jumped in size',
    advice: 'Look at what the request added. Everything after it pays for that size again.',
  },
  'slow-first-content/v1': {
    label: 'Slow to start responding',
    advice: 'Try a smaller context, a faster model or a lower reasoning setting for this step.',
  },
  'missing-usage/v1': {
    label: 'Token counts missing',
    advice:
      'For OpenAI-compatible streams, ask your client to include usage. Until then, totals leave these requests out.',
  },
  'incomplete-capture/v1': {
    label: 'Recorded only in part',
    advice: 'Read the reason on each request. Large bodies and dropped connections cause most.',
  },
};

/** Rules that read prompts and responses, so they need more than timings and sizes. */
export const CONTENT_RULES: ReadonlySet<string> = new Set([
  'repeated-tool-call/v1',
  'repeated-large-context/v1',
  'large-tool-result/v1',
  'tool-error/v1',
  'context-growth/v1',
]);

/** An address for one finding that survives a new analysis: its rule, and a number after the first. */
export function findingPath<T extends { ruleId: string }>(finding: T, all: T[]): string {
  const nth = all.filter((item) => item.ruleId === finding.ruleId).indexOf(finding);
  return `${finding.ruleId.split('/')[0]}${nth > 0 ? `.${nth + 1}` : ''}`;
}

// ---------------------------------------------------------------- shapes the dashboard reads

export const RANGES = ['24h', '7d', '30d', '90d', 'all'] as const;
export type Range = (typeof RANGES)[number];
export type Unit = 'hour' | 'day' | 'week';

export type Totals = {
  sessions: number;
  requests: number;
  failed: number;
  /** Requests whose cost is known. */
  priced: number;
  costMicros: number;
  cost: CostParts;
  tokens: TokenParts;
  firstMedianMs: number | null;
};
export type ModelStat = {
  /** Null when no model name was sent. */
  model: string | null;
  requests: number;
  failed: number;
  priced: number;
  costMicros: number;
  tokens: TokenParts;
  firstMedianMs: number | null;
  slowMs: number | null;
  tokensPerSecond: number | null;
};
export type Bucket = {
  at: string;
  sessions: number;
  firstMedianMs: number | null;
  /** Part of the input that came from the cache, or null without token counts. */
  cacheShare: number | null;
  /** In the order of `Overview.models`. */
  models: Array<{
    costMicros: number;
    /** Requests whose cost is known. */
    priced: number;
    tokens: number;
    requests: number;
    failed: number;
  }>;
};
export type FindingGroup = {
  ruleId: string;
  severity: Severity;
  sessions: number;
  count: number;
  latest: { sessionId: string; title: string };
};
export type Overview = {
  range: Range;
  unit: Unit;
  from: string | null;
  totals: Totals;
  /** The period just before, or null when nothing was recorded in it. */
  previous: Totals | null;
  models: ModelStat[];
  /** Every model on record, most used first, so a color stays with its model in any range. */
  known: string[];
  /** Whether there is any request, in this period or not. */
  recorded: boolean;
  buckets: Bucket[];
  tools: Array<ToolStat & { sessions: number }>;
  findings: FindingGroup[];
};

export type SessionCard = Session & {
  costMicros: number | null;
  cacheRead: number;
  findings: number;
  severity: Severity | null;
  /** About how much text is kept. Zero for recordings of timings only. */
  storedBytes: number;
  strip: StripMark[];
};
export type StorageUsage = { usedBytes: number; warning: boolean };
export const SORTS = [
  'newest',
  'cost',
  'tokens',
  'requests',
  'duration',
  'findings',
  'size',
] as const;
export type Sort = (typeof SORTS)[number];
export type SessionList = {
  items: SessionCard[];
  /** Everything that matches, not only the page in `items`. */
  total: { sessions: number; requests: number; tokens: number; costMicros: number | null };
  /** Every model on record, for the filter. */
  models: string[];
};

export type Story = {
  prompts: string[];
  answer: { text: string; sequence: number } | null;
  context: { parts: Composition; sequence: number } | null;
};
