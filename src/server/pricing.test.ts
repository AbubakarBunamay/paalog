import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { estimateSessionCost, loadPrices, requestCost } from './pricing.js';

describe('pricing', () => {
  it('prices known usage and reports coverage for the rest', () => {
    const result = estimateSessionCost([
      { model: 'gpt-4.1-mini', usage: { input: 1000, output: 1000 } },
      { model: 'gpt-4.1-mini', usage: null },
      { model: 'local-llama', usage: { input: 1, output: 1 } },
    ]);
    expect(result).toMatchObject({
      amountMicros: 2000,
      knownRequests: 1,
      totalRequests: 3,
      unknownModels: ['local-llama'],
    });
  });
  it('leaves the total unknown instead of reporting zero', () => {
    expect(estimateSessionCost([{ model: 'x', usage: null }]).amountMicros).toBeNull();
  });
  it('bills cache reads and writes at their own rates', () => {
    const usage = { input: 1000, output: 100, cacheRead: 700, cacheWrite: 200, cacheWriteLong: 50 };
    // 50 uncached x 4 + 700 x 0.2 + 200 x 5 + 50 x 8 + 100 x 20
    expect(requestCost('claude-opus-5-6', usage)).toBeCloseTo(3740);
  });
  it('switches the whole request to long-context rates past the threshold', () => {
    expect(requestCost('claude-haiku-5-5', { input: 100_000, output: 0 })).toBeCloseTo(10_000);
    expect(requestCost('claude-haiku-5-5', { input: 200_000, output: 0 })).toBeCloseTo(100_000);
  });
  it('matches dated, vendor-prefixed and tagged model names but not other variants', () => {
    const usage = { input: 1_000_000, output: 0 };
    for (const model of [
      'claude-haiku-4-5-20251001',
      'anthropic/claude-haiku-4.5',
      'claude-haiku-4-5@20251001',
      'claude-haiku-4-5[1m]',
    ])
      expect(requestCost(model, usage)).toBe(1_000_000);
    expect(requestCost('gpt-4.1-nano', usage)).toBeNull();
  });
  it('reads overrides from pricing.json and rejects malformed ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paalog-prices-'));
    writeFileSync(join(dir, 'pricing.json'), '{"my-model":{"input":1,"output":2}}');
    expect(requestCost('my-model', { input: 1, output: 1 }, loadPrices(dir))).toBe(3);
    writeFileSync(join(dir, 'pricing.json'), '{"my-model":{"input":"1"}}');
    expect(() => loadPrices(dir)).toThrow(/my-model/);
  });
});
