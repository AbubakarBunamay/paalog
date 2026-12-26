import type { Request } from '../shared/contracts.js';
import { failed, flightStrip } from '../shared/flight.js';
import {
  addCost,
  type Bucket,
  composition,
  COST_PARTS,
  type CostParts,
  type FindingGroup,
  type ModelStat,
  noCost,
  type Overview,
  percentile,
  prompts,
  type Range,
  type SessionCard,
  type SessionList,
  type Severity,
  type Sort,
  type Story,
  tokenParts,
  type Totals,
  type Unit,
  worst,
} from '../shared/insights.js';
import { viewsOf } from './analysis.js';
import { type PriceTable, requestCostParts } from './pricing.js';
import { MAX_OBSERVATION_BYTES } from './proxy.js';
import { MAX_LISTED, type RequestFact, type Storage } from './storage.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LENGTH: Record<Range, number | null> = {
  '24h': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
  '90d': 90 * DAY,
  all: null,
};

const sum = (parts: CostParts) => COST_PARTS.reduce((total, key) => total + parts[key], 0);

type Priced = RequestFact & { cost: CostParts | null };

function totalsOf(facts: Priced[]): Totals {
  const cost = facts.reduce((total, fact) => addCost(total, fact.cost), noCost());
  return {
    sessions: new Set(facts.map((fact) => fact.sessionId)).size,
    requests: facts.length,
    failed: facts.filter(isFailure).length,
    priced: facts.filter((fact) => fact.cost).length,
    costMicros: sum(cost),
    cost,
    tokens: tokenParts(facts.map((fact) => fact.usage)),
    firstMedianMs: percentile(answered(facts), 0.5),
  };
}
/** A cancelled request is not the API's failure, so it does not count as one. */
const isFailure = (fact: RequestFact) => failed(fact) && fact.lifecycle !== 'interrupted';
/** Refusals come back at once, which would make a failing model look fast. */
const answered = (facts: RequestFact[]) =>
  facts.flatMap((fact) =>
    fact.firstContentMs !== null && !failed(fact) ? [fact.firstContentMs] : [],
  );

/** Start of the hour, day or Monday-based week, on this computer's clock. */
function startOf(unit: Unit, time: number): Date {
  const date = new Date(time);
  if (unit === 'hour') date.setMinutes(0, 0, 0);
  else date.setHours(0, 0, 0, 0);
  if (unit === 'week') date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date;
}
function next(unit: Unit, from: Date): Date {
  const date = new Date(from);
  if (unit === 'hour') date.setTime(date.getTime() + HOUR);
  // Not a fixed number of hours: clocks change twice a year.
  else date.setDate(date.getDate() + (unit === 'week' ? 7 : 1));
  return date;
}

export function overview(
  storage: Storage,
  prices: PriceTable,
  range: Range,
  now = Date.now(),
): Overview {
  const length = LENGTH[range];
  const iso = (time: number) => new Date(time).toISOString();
  const all: Priced[] = storage
    .requestFacts(length === null ? undefined : iso(now - 2 * length))
    .map((fact) => ({ ...fact, cost: requestCostParts(fact.model, fact.usage, prices) }));
  // Whole hours or days, the current one included, so the first column is never a fragment.
  const step = range === '24h' ? HOUR : DAY;
  const from =
    length === null ? null : startOf(range === '24h' ? 'hour' : 'day', now - length + step);
  const cut = from?.toISOString() ?? '';
  const facts = all.filter((fact) => fact.startedAt >= cut);
  const earlier = from
    ? all.filter((fact) => fact.startedAt < cut && fact.startedAt >= iso(2 * from.getTime() - now))
    : [];

  const byModel = Map.groupBy(facts, (fact) => fact.model);
  const models = [...byModel].map(([model, items]): ModelStat => {
    const totals = totalsOf(items);
    const speeds = items.flatMap((fact) => {
      const seconds = ((fact.durationMs ?? 0) - (fact.firstContentMs ?? 0)) / 1000;
      // Too short to measure: the whole answer arrived in one piece.
      return !failed(fact) && fact.usage?.output && seconds > 0.2
        ? [fact.usage.output / seconds]
        : [];
    });
    return {
      model,
      requests: totals.requests,
      failed: totals.failed,
      priced: totals.priced,
      costMicros: totals.costMicros,
      tokens: totals.tokens,
      firstMedianMs: totals.firstMedianMs,
      slowMs: percentile(answered(items), 0.95),
      tokensPerSecond: percentile(speeds, 0.5),
    };
  });
  models.sort((a, b) => b.costMicros - a.costMicros || b.requests - a.requests);

  const first = from?.getTime() ?? Math.min(now, ...facts.map((f) => Date.parse(f.startedAt)));
  const span = now - first;
  const unit: Unit =
    range === '24h' || span <= 2 * DAY ? 'hour' : span <= 100 * DAY ? 'day' : 'week';
  const buckets: Bucket[] = [];
  for (let at = startOf(unit, first); at.getTime() <= now; at = next(unit, at))
    buckets.push({
      at: at.toISOString(),
      sessions: 0,
      firstMedianMs: null,
      cacheShare: null,
      models: models.map(() => ({ costMicros: 0, priced: 0, tokens: 0, requests: 0, failed: 0 })),
    });
  const position = new Map(buckets.map((bucket, index) => [bucket.at, index]));
  const column = new Map(models.map((stat, index) => [stat.model, index]));
  for (const fact of facts) {
    const index = position.get(startOf(unit, Date.parse(fact.startedAt)).toISOString());
    if (index === undefined) continue;
    const cell = buckets[index].models[column.get(fact.model)!];
    cell.requests += 1;
    cell.failed += isFailure(fact) ? 1 : 0;
    cell.tokens += (fact.usage?.input ?? 0) + (fact.usage?.output ?? 0);
    cell.costMicros += fact.cost ? sum(fact.cost) : 0;
    cell.priced += fact.cost ? 1 : 0;
  }

  const inBucket = Map.groupBy(facts, (fact) =>
    startOf(unit, Date.parse(fact.startedAt)).toISOString(),
  );
  for (const bucket of buckets) {
    const own = inBucket.get(bucket.at) ?? [];
    const { fresh, cacheRead, cacheWrite } = tokenParts(own.map((fact) => fact.usage));
    const input = fresh + cacheRead + cacheWrite;
    bucket.sessions = new Set(own.map((fact) => fact.sessionId)).size;
    bucket.firstMedianMs = percentile(answered(own), 0.5);
    bucket.cacheShare = input ? cacheRead / input : null;
  }

  const active = new Set(facts.map((fact) => fact.sessionId));
  const findings = new Map<string, FindingGroup>();
  const seen = new Map<string, Set<string>>();
  for (const row of storage.findingRows()) {
    if (!active.has(row.sessionId)) continue;
    // Rows come newest session first, so the first of a rule is its latest example.
    const group = findings.get(row.ruleId) ?? {
      ruleId: row.ruleId,
      severity: row.severity,
      sessions: 0,
      count: 0,
      latest: { sessionId: row.sessionId, title: row.title },
    };
    group.count += 1;
    group.severity = worst(group.severity, row.severity)!;
    const sessions = seen.get(row.ruleId) ?? new Set();
    seen.set(row.ruleId, sessions.add(row.sessionId));
    group.sessions = sessions.size;
    findings.set(row.ruleId, group);
  }

  return {
    range,
    unit,
    from: from?.toISOString() ?? null,
    totals: totalsOf(facts),
    previous: earlier.length ? totalsOf(earlier) : null,
    models,
    known: storage.knownModels(),
    recorded: storage.hasRequests(),
    buckets,
    tools: storage.toolTotals(cut),
    findings: [...findings.values()],
  };
}

const kept = (bytes: number) => Math.min(bytes, MAX_OBSERVATION_BYTES);

/** The session list: what matches, its totals, and one page of it with thumbnails. */
export function sessionCards(
  storage: Storage,
  prices: PriceTable,
  query: {
    q?: string;
    status?: string;
    model?: string;
    rule?: string;
    /** Only sessions with a request at or after this moment. */
    since?: string;
    /** And before this one. */
    until?: string;
    sort: Sort;
    limit: number;
  },
): SessionList {
  const { sort, limit, since = '', until = '\uffff', ...filter } = query;
  const facts = Map.groupBy(storage.requestFacts(), (fact) => fact.sessionId);
  const findings = Map.groupBy(storage.findingRows(), (row) => row.sessionId);
  const found = storage
    .listSessions({ ...filter, limit: MAX_LISTED })
    .filter(
      ({ id }) =>
        (!query.since && !query.until) ||
        facts.get(id)?.some(({ startedAt }) => startedAt >= since && startedAt < until),
    );
  const cards = found.map((session) => {
    const own = facts.get(session.id) ?? [];
    const costs = own.flatMap((fact) => requestCostParts(fact.model, fact.usage, prices) ?? []);
    const rows = findings.get(session.id) ?? [];
    return {
      ...session,
      costMicros: costs.length ? costs.reduce((total, parts) => total + sum(parts), 0) : null,
      cacheRead: own.reduce((total, fact) => total + (fact.usage?.cacheRead ?? 0), 0),
      findings: rows.length,
      storedBytes:
        session.captureMode === 'content'
          ? own.reduce(
              (total, fact) => total + kept(fact.requestBytes) + kept(fact.responseBytes),
              0,
            )
          : 0,
      severity: rows.reduce<Severity | null>((most, row) => worst(most, row.severity), null),
    };
  });
  const measure: Record<Sort, (card: (typeof cards)[number]) => number> = {
    newest: () => 0,
    cost: (card) => card.costMicros ?? -1,
    tokens: (card) => (card.tokens ? card.tokens.input + card.tokens.output : -1),
    requests: (card) => card.requestCount,
    duration: (card) => card.durationMs ?? -1,
    findings: (card) => card.findings,
    size: (card) => card.storedBytes,
  };
  // Sorting is stable, so equal sessions stay newest first.
  cards.sort((a, b) => measure[sort](b) - measure[sort](a));
  return {
    items: cards
      .slice(0, limit)
      .map((card): SessionCard => ({ ...card, strip: flightStrip(facts.get(card.id) ?? []) })),
    total: {
      sessions: cards.length,
      requests: cards.reduce((total, card) => total + card.requestCount, 0),
      tokens: cards.reduce(
        (total, card) => total + (card.tokens ? card.tokens.input + card.tokens.output : 0),
        0,
      ),
      costMicros: cards.some((card) => card.costMicros !== null)
        ? cards.reduce((total, card) => total + (card.costMicros ?? 0), 0)
        : null,
    },
    models: storage.knownModels().sort(),
  };
}

/** How many of the newest requests to look through for the main conversation. */
const STORY_LOOKBACK = 8;

/**
 * What was asked and what came back. Agents send small requests on the side, so this follows the
 * longest conversation among the newest ones.
 */
export function sessionStory(storage: Storage, requests: Request[]): Story {
  const views = requests.slice(-STORY_LOOKBACK).flatMap((request) => {
    const detail = storage.getRequest(request.id);
    return detail?.content.length
      ? [{ sequence: request.sequence, ...viewsOf(request.protocol, detail.content) }]
      : [];
  });
  const sized = views.filter((view) => view.request);
  const size = (view: (typeof views)[number]) => view.request!.turns.length;
  const main = sized.reduce<(typeof views)[number] | null>(
    (best, view) => (!best || size(view) >= size(best) ? view : best),
    null,
  );
  const text = (view: (typeof views)[number]) =>
    (view.response?.parts ?? [])
      .filter((part) => part.kind === 'text')
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join('\n\n');
  const answer = main && text(main) ? main : views.findLast((view) => text(view));
  return {
    prompts: main ? prompts(main.request!) : [],
    answer: answer ? { text: text(answer), sequence: answer.sequence } : null,
    context: main ? { parts: composition(main.request!), sequence: main.sequence } : null,
  };
}
