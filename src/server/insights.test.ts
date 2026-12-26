import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RULES } from '../shared/insights.js';
import { seedDemo, seedHistory } from './demo.js';
import { overview, sessionCards, sessionStory } from './insights.js';
import { estimateSessionCost, PRICES, requestCost, requestCostParts } from './pricing.js';
import { Storage } from './storage.js';

let storage: Storage;
beforeEach(() => {
  storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-insights-')));
});
afterEach(() => storage.db.close());

// Only read from, so it is written once.
let demo: Storage;
beforeAll(() => {
  demo = new Storage(mkdtempSync(join(tmpdir(), 'paalog-insights-demo-')));
  seedDemo(demo);
  seedHistory(demo);
}, 30_000);
afterAll(() => demo.db.close());

const add = (startedAt: string, extra: Record<string, unknown> = {}) => {
  const sessionId = storage.createSession({
    name: 'x',
    source: 'capture',
    provider: 'fixture',
    createdAt: startedAt,
  });
  storage.createRequest({
    ...{ sessionId, sequence: 1, method: 'POST', route: '/v1/messages' },
    ...{ protocol: 'anthropic-messages', model: 'claude-opus-5-6', statusCode: 200 },
    ...{ lifecycle: 'completed', startedAt, completedAt: startedAt, timeToHeadersMs: 1 },
    ...{ firstContentMs: 100, durationMs: 1100, requestBytes: 1, responseBytes: 1 },
    ...{ captureComplete: true, captureWarning: null, usage: { input: 1000, output: 50 } },
    ...extra,
  });
  return sessionId;
};

describe('overview', () => {
  const now = new Date(2026, 5, 17, 15, 30).getTime();
  const daysAgo = (days: number, hour = 12) => new Date(2026, 5, 17 - days, hour).toISOString();

  it('is empty before anything is recorded', () => {
    const data = overview(storage, PRICES, 'all', now);
    expect(data).toMatchObject({ known: [], models: [], previous: null });
    expect(data.totals).toMatchObject({ requests: 0, firstMedianMs: null });
  });
  it('puts whole local days in a range and compares with the days before', () => {
    add(daysAgo(0));
    add(daysAgo(6, 0));
    add(daysAgo(7, 23));
    const data = overview(storage, PRICES, '7d', now);
    expect(data.buckets).toHaveLength(7);
    expect(data.buckets.map((bucket) => bucket.models[0].requests)).toEqual([1, 0, 0, 0, 0, 0, 1]);
    expect(data.totals.requests).toBe(2);
    expect(data.previous?.requests).toBe(1);
  });
  it('keeps every request in some column whatever the range', () => {
    for (const range of ['24h', '7d', '30d', '90d', 'all'] as const) {
      const data = overview(demo, PRICES, range);
      const drawn = data.buckets.flatMap((bucket) => bucket.models);
      expect(drawn.reduce((sum, cell) => sum + cell.requests, 0)).toBe(data.totals.requests);
      expect(drawn.reduce((sum, cell) => sum + cell.costMicros, 0)).toBeCloseTo(
        data.totals.costMicros,
        3,
      );
    }
  });
  it('leaves cancelled requests out of failures and refusals out of speed', () => {
    add(daysAgo(1), { lifecycle: 'interrupted' });
    add(daysAgo(1), { lifecycle: 'failed', statusCode: 429, firstContentMs: 1, usage: null });
    add(daysAgo(1));
    const { totals, models } = overview(storage, PRICES, '7d', now);
    expect(totals).toMatchObject({ requests: 3, failed: 1, priced: 2, firstMedianMs: 100 });
    expect(models[0].tokensPerSecond).toBe(50);
  });
  it('measures each column on its own and leaves empty ones unmeasured', () => {
    const usage = { input: 100, output: 1, cacheRead: 75 };
    add(daysAgo(1), { usage, firstContentMs: 300 });
    add(daysAgo(1), { usage: { input: 100, output: 1 }, firstContentMs: 500 });
    const { buckets } = overview(storage, PRICES, '7d', now);
    expect(buckets.at(-2)).toMatchObject({ sessions: 2, firstMedianMs: 300, cacheShare: 0.375 });
    expect(buckets.at(-1)).toMatchObject({ sessions: 0, firstMedianMs: null, cacheShare: null });
  });
  it('groups by week once days no longer fit', () => {
    add(daysAgo(300));
    add(daysAgo(0));
    const data = overview(storage, PRICES, 'all', now);
    expect(data.unit).toBe('week');
    expect(new Date(data.buckets[0].at).getDay()).toBe(1);
  });
});

describe('session list', () => {
  const list = (query = {}) =>
    sessionCards(demo, PRICES, { sort: 'newest', limit: 1000, ...query });

  it('finds as many sessions for a finding as the overview counted', () => {
    const data = overview(demo, PRICES, '30d');
    expect(data.findings.length).toBeGreaterThan(3);
    for (const { ruleId, sessions } of data.findings)
      expect(list({ rule: ruleId, since: data.from! }).total.sessions).toBe(sessions);
  });
  it('lists the sessions of a column as the overview counted them', () => {
    const { buckets } = overview(demo, PRICES, '30d');
    buckets.forEach(({ at, sessions }, index) =>
      expect(list({ since: at, until: buckets[index + 1]?.at }).total.sessions).toBe(sessions),
    );
  });
  it('measures sessions by what is kept of them', () => {
    const at = '2026-06-01T12:00:00.000Z';
    const long = { requestBytes: 5 * 1024 * 1024, responseBytes: 10 };
    const ids = [add(at), add(at, long), add(at, long)];
    storage.db.prepare("UPDATE sessions SET capture_mode = 'metadata' WHERE id = ?").run(ids[2]);
    const { items } = sessionCards(storage, PRICES, { sort: 'size', limit: 10 });
    const sizes = new Map(items.map((item) => [item.id, item.storedBytes]));
    expect(ids.map((id) => sizes.get(id))).toEqual([2, 2 * 1024 * 1024 + 10, 0]);
    expect(items[0].id).toBe(ids[1]);
  });
  it('sorts before it cuts, and totals everything that matches', () => {
    const all = list();
    const top = list({ sort: 'cost', limit: 3 });
    const costs = all.items.map((item) => item.costMicros ?? -1).sort((a, b) => b - a);
    expect(top.items.map((item) => item.costMicros)).toEqual(costs.slice(0, 3));
    // Sums of the same costs in another order can differ in the last digit.
    const { costMicros, ...counts } = all.total;
    expect(top.total).toMatchObject(counts);
    expect(top.total.costMicros).toBeCloseTo(costMicros, 3);
  });
  it('filters by any model a session used', () => {
    const { items, models } = list({ model: 'gpt-6.2-sol' });
    expect(items.map((item) => item.name)).toEqual(['Nightly changelog']);
    expect(models).toContain('claude-haiku-5-5');
  });
  it('names and advises on every rule the analyzer can raise', () => {
    for (const { ruleId } of demo.findingRows()) expect(RULES[ruleId]).toBeDefined();
  });
});

describe('story', () => {
  it('has the prompt, the last answer and what filled the context', () => {
    const [large] = seedDemo(storage);
    const story = sessionStory(storage, storage.listRequests(large));
    expect(story.prompts).toEqual([expect.stringContaining('invoice due date')]);
    expect(story.answer).toMatchObject({ sequence: 4, text: expect.stringContaining('passes') });
    expect(story.context!.parts.results).toBeGreaterThan(0);
  });
  it('is empty without recorded text', () => {
    const story = sessionStory(storage, storage.listRequests(add(new Date().toISOString())));
    expect(story).toEqual({ prompts: [], answer: null, context: null });
  });
});

describe('cost parts', () => {
  it('add up to the cost and say what caching saved', () => {
    const usage = { input: 1000, output: 10, cacheRead: 600, cacheWrite: 200, cacheWriteLong: 100 };
    const parts = requestCostParts('claude-opus-5-6', usage)!;
    const { fresh, cacheRead, cacheWrite, output, saved } = parts;
    const cost = fresh + cacheRead + cacheWrite + output;
    expect(requestCost('claude-opus-5-6', usage)).toBe(cost);
    expect(estimateSessionCost([{ model: 'claude-opus-5-6', usage }]).amountMicros).toBe(cost);
    expect(cost + saved).toBeCloseTo(1000 * 4 + 10 * 20);
  });
});
