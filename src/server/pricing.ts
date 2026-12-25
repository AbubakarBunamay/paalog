import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CostEstimate, Usage } from '../shared/contracts.js';
import type { CostParts } from '../shared/insights.js';

/** USD per million tokens. */
export type Rates = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWriteLong?: number;
  /** Rates for the whole request once its prompt exceeds `above` tokens. */
  long?: Rates & { above: number };
};
export type PriceTable = { revision: string; models: Record<string, Rates> };

/** Anthropic cache writes cost 1.25x input for five minutes and 2x for an hour. */
const claude = (input: number, cacheRead: number, output: number): Rates => ({
  input,
  output,
  cacheRead,
  cacheWrite: input * 1.25,
  cacheWriteLong: input * 2,
});
const gpt = (input: number, cacheRead: number, output: number, long = false): Rates => ({
  input,
  output,
  cacheRead,
  ...(long
    ? {
        long: {
          above: 272_000,
          input: input * 2,
          output: output * 1.5,
          cacheRead: cacheRead * 2,
        },
      }
    : {}),
});

/**
 * Published list prices, checked 2026-12-23 against
 * https://platform.claude.com/docs/en/about-claude/pricing and
 * https://developers.openai.com/api/docs/pricing. Bump the revision with any change.
 */
export const PRICES: PriceTable = {
  revision: '2026-12-23',
  models: {
    'claude-fable-5-2': claude(8, 0.2, 40),
    'claude-mythos-5-2': claude(8, 0.2, 40),
    'claude-fable-5-1': claude(10, 0.25, 50),
    'claude-mythos-5-1': claude(10, 0.25, 50),
    'claude-fable-5': claude(10, 1, 50),
    'claude-mythos-5': claude(10, 1, 50),
    'claude-opus-5-6': claude(4, 0.2, 20),
    'claude-opus-5-5': claude(4, 0.2, 20),
    'claude-opus-5': claude(5, 0.5, 25),
    'claude-opus-4-8': claude(5, 0.5, 25),
    'claude-opus-4-7': claude(5, 0.5, 25),
    'claude-opus-4-6': claude(5, 0.5, 25),
    'claude-opus-4-5': claude(5, 0.5, 25),
    'claude-sonnet-5-6': claude(2, 0.1, 10),
    'claude-sonnet-5-5': claude(2, 0.1, 10),
    'claude-sonnet-5': claude(2, 0.2, 10),
    'claude-sonnet-4-6': claude(3, 0.3, 15),
    'claude-sonnet-4-5': claude(3, 0.3, 15),
    'claude-haiku-5-5': {
      ...claude(0.1, 0.01, 0.5),
      long: { above: 100_000, ...claude(0.5, 0.05, 2.5) },
    },
    'claude-haiku-4-5': claude(1, 0.1, 5),
    'gpt-6.3-astra': gpt(8, 0.4, 40, true),
    'gpt-6.2-astra': gpt(8, 0.4, 40, true),
    'gpt-6-astra': gpt(10, 1, 50, true),
    'gpt-6.2-sol': gpt(2, 0.1, 10, true),
    'gpt-6.1-sol': gpt(2, 0.1, 10, true),
    'gpt-6-sol': gpt(2, 0.2, 10, true),
    'gpt-6.1-terra': gpt(1, 0.05, 5, true),
    'gpt-6-luna': gpt(0.1, 0.01, 0.5, true),
    'gpt-5.6-sol': gpt(5, 0.5, 30, true),
    'gpt-5.6-terra': gpt(2, 0.2, 12, true),
    'gpt-5.6-luna': gpt(0.2, 0.02, 1.2, true),
    'gpt-5.5': gpt(5, 0.5, 30, true),
    'gpt-5.4': gpt(2.5, 0.25, 15, true),
    'gpt-5.4-mini': gpt(0.75, 0.075, 4.5),
    'gpt-5.4-nano': gpt(0.2, 0.02, 1.25),
    'gpt-5.3-codex': gpt(1.75, 0.175, 14),
    'gpt-5.2': gpt(1.75, 0.175, 14),
    'gpt-5.1': gpt(1.25, 0.125, 10),
    'gpt-4.1': gpt(2, 0.5, 8),
    'gpt-4.1-mini': gpt(0.4, 0.1, 1.6),
    'gpt-4o': gpt(2.5, 1.25, 10),
    'gpt-4o-mini': gpt(0.15, 0.075, 0.6),
  },
};

/** Drops the parts of a model name that do not change its price: vendor, date and context tags. */
function canonical(model: string): string {
  let name = model
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/\[.*\]$/, '')
    .replace(/[@-](?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest)$/, '');
  if (name.startsWith('claude-')) name = name.replaceAll('.', '-');
  return name;
}

/** Reads optional `<data-dir>/pricing.json`: `{ "model-id": { "input": 1, "output": 2 } }`. */
export function loadPrices(dataDir: string): PriceTable {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, 'pricing.json'), 'utf8');
  } catch {
    return PRICES;
  }
  const models: Record<string, Rates> = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('pricing.json is not valid JSON');
  }
  for (const [model, rates] of Object.entries(parsed as Record<string, Rates>)) {
    if (![rates?.input, rates?.output].every((rate) => Number.isFinite(rate) && rate >= 0))
      throw new Error(`pricing.json: "${model}" needs numeric input and output rates`);
    models[canonical(model)] = rates;
  }
  return {
    revision: `${PRICES.revision} + pricing.json`,
    models: { ...PRICES.models, ...models },
  };
}

/** Micro-dollars for one request by what they paid for, or null when that is unknown. */
export function requestCostParts(
  model: string | null,
  usage: Usage | null,
  table: PriceTable = PRICES,
): CostParts | null {
  const base = model ? table.models[canonical(model)] : undefined;
  if (!base || !usage || usage.input === null || usage.output === null) return null;
  const rates = base.long && usage.input > base.long.above ? base.long : base;
  const read = usage.cacheRead ?? 0;
  const write = usage.cacheWrite ?? 0;
  const writeLong = usage.cacheWriteLong ?? 0;
  const uncached = Math.max(usage.input - read - write - writeLong, 0);
  // USD per million tokens equals micro-dollars per token.
  const cacheRead = read * (rates.cacheRead ?? rates.input);
  const cacheWrite =
    write * (rates.cacheWrite ?? rates.input) +
    writeLong * (rates.cacheWriteLong ?? rates.cacheWrite ?? rates.input);
  return {
    fresh: uncached * rates.input,
    cacheRead,
    cacheWrite,
    output: usage.output * rates.output,
    saved: (read + write + writeLong) * rates.input - cacheRead - cacheWrite,
  };
}

/** Micro-dollars for one request, or null when the model or its counters are unknown. */
export function requestCost(
  model: string | null,
  usage: Usage | null,
  table: PriceTable = PRICES,
): number | null {
  const parts = requestCostParts(model, usage, table);
  return parts && parts.fresh + parts.cacheRead + parts.cacheWrite + parts.output;
}

export function estimateSessionCost(
  requests: Array<{ model: string | null; usage: Usage | null }>,
  table: PriceTable = PRICES,
): CostEstimate {
  let amount = 0;
  let known = 0;
  const unknown = new Set<string>();
  for (const { model, usage } of requests) {
    const cost = requestCost(model, usage, table);
    if (cost === null) {
      if (model && !table.models[canonical(model)]) unknown.add(model);
    } else {
      amount += cost;
      known += 1;
    }
  }
  return {
    currency: 'USD',
    amountMicros: known ? Math.round(amount) : null,
    knownRequests: known,
    totalRequests: requests.length,
    pricingRevision: table.revision,
    unknownModels: [...unknown],
  };
}
