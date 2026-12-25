import { describe, expect, it } from 'vitest';
import { change, moneyTick, share } from '../client/format.js';
import { parseRequest } from './conversation.js';
import { flightStrip, layoutFlight } from './flight.js';
import {
  composition,
  percentile,
  prompts,
  splitTime,
  tokenParts,
  toolStats,
  findingPath,
  RULES,
  CONTENT_RULES,
} from './insights.js';

const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const request = (sequence: number, start: number, first: number | null, ms: number | null) => ({
  sequence,
  startedAt: at(start),
  firstContentMs: first,
  durationMs: ms,
  requestBytes: 100 * sequence,
  usage: { input: 10 * sequence, output: 1 },
  lifecycle: ms === null ? ('streaming' as const) : ('completed' as const),
  statusCode: 200,
});

describe('splitTime', () => {
  it('counts every moment once when requests overlap', () => {
    const split = splitTime([request(1, 0, 100, 300), request(2, 200, 50, 400)]);
    // 0-100 waiting, 100-600 responding: the second starts while the first still responds.
    expect(split).toEqual({ waiting: 100, responding: 500, between: 0 });
  });
  it('counts gaps, and a request still open up to now', () => {
    const now = Date.parse(at(1500));
    expect(splitTime([request(1, 0, 100, 300), request(2, 1000, null, null)], now)).toEqual({
      waiting: 600,
      responding: 200,
      between: 700,
    });
    expect(splitTime([])).toEqual({ waiting: 0, responding: 0, between: 0 });
  });
});

describe('numbers', () => {
  it('splits input so that no token counts twice', () => {
    const usage = { input: 100, output: 7, cacheRead: 60, cacheWrite: 10, cacheWriteLong: 5 };
    expect(tokenParts([usage, null, { input: 20, output: null }])).toEqual({
      fresh: 45,
      cacheRead: 60,
      cacheWrite: 15,
      output: 7,
    });
  });
  it('takes percentiles from values that happened', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([9, 1, 5], 0.5)).toBe(5);
    expect(percentile([9, 1, 5], 0.95)).toBe(9);
  });
  it('groups tool calls by name, busiest first', () => {
    const call = (name: string, isError: boolean, resultBytes: number | null) => ({
      ...{ name, isError, resultBytes },
    });
    expect(toolStats([call('b', true, null), call('a', false, 5), call('a', true, 6)])).toEqual([
      { name: 'a', calls: 2, errors: 1, resultBytes: 11 },
      { name: 'b', calls: 1, errors: 1, resultBytes: 0 },
    ]);
  });
  it('never rounds something to nothing or most to all', () => {
    expect([share(1, 1000), share(999, 1000), share(0, 10), share(5, 10), share(1, 0)]).toEqual([
      '<1%',
      '>99%',
      '0%',
      '50%',
      '0%',
    ]);
  });
  it('describes a change without dividing by zero', () => {
    expect([change(10, 25), change(10, 5), change(0, 3), change(3, 0), change(4, 4)]).toEqual([
      '2.5×',
      '−50%',
      'Up from 0',
      'Down to 0',
      'Same',
    ]);
    expect(change(750, 1)).toBe('Over 99% less');
    expect(change(null, 3)).toBe('–');
  });
  it('writes axis money without rounding a tick away', () => {
    expect([0, 200_000, 2_500, 3_000_000, 25_000].map(moneyTick)).toEqual([
      '$0',
      '$0.20',
      '$0.0025',
      '$3',
      '$0.025',
    ]);
  });
});

describe('what a request is made of', () => {
  const view = parseRequest(
    'anthropic-messages',
    JSON.stringify({
      system: 'Be brief',
      messages: [
        { role: 'user', content: '<system-reminder>Rules</system-reminder>Fix it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'ls', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: 'a.ts' }] },
        { role: 'user', content: 'Now the tests' },
      ],
    }),
  )!;
  it('keeps context the client added apart from what was typed', () => {
    const parts = composition(view);
    expect(parts.user).toBe('Fix itNow the tests'.length);
    expect(parts.system).toBe('Be brief<system-reminder>Rules</system-reminder>'.length);
    expect(parts.results).toBeGreaterThanOrEqual(4);
    expect(parts.model).toBeGreaterThan(0);
  });
  it('lists only what a person typed', () => {
    expect(prompts(view)).toEqual(['Fix it', 'Now the tests']);
  });
});

describe('flight', () => {
  it('shortens an idle night so the work stays visible', () => {
    const plan = layoutFlight([request(1, 0, 10, 4000), request(2, 36_000_000, 10, 4000)]);
    expect(plan.breaks).toHaveLength(1);
    expect(plan.total).toBeLessThan(10_000);
  });
  it('draws hundreds of requests as a strip without overlaps', () => {
    const strip = flightStrip(
      Array.from({ length: 700 }, (_, index) => request(index + 1, index * 50, 10, 200)),
    );
    expect(strip.length).toBeLessThanOrEqual(60);
    strip.forEach(([start, width], index) =>
      expect(start + width).toBeLessThanOrEqual(strip[index + 1]?.[0] ?? 60),
    );
    expect(flightStrip([])).toEqual([]);
  });
});

describe('findings', () => {
  it('gives each finding its own address, numbered after the first of a rule', () => {
    const all = ['tool-error/v1', 'large-tool-result/v1', 'large-tool-result/v1'].map((ruleId) => ({
      ruleId,
    }));
    expect(all.map((finding) => findingPath(finding, all))).toEqual([
      'tool-error',
      'large-tool-result',
      'large-tool-result.2',
    ]);
  });
  it('only marks rules that exist as needing content', () => {
    for (const rule of CONTENT_RULES) expect(RULES).toHaveProperty([rule]);
  });
});
