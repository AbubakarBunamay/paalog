import {
  type Composition,
  COST_PARTS,
  type CostParts,
  splitTime,
  tokenParts,
} from '../shared/insights';
import type { PricedRequest } from './api';
import type { Share, Slot } from './charts';

/** The same part has the same color in every chart, whether it is counted in tokens or dollars. */
const PARTS: Record<(typeof COST_PARTS)[number], [string, Slot]> = {
  fresh: ['Uncached input', 1],
  cacheRead: ['Cache reads', 2],
  cacheWrite: ['Cache writes', 3],
  output: ['Output', 4],
};
const shares = (parts: Record<(typeof COST_PARTS)[number], number>): Share[] =>
  COST_PARTS.map((key) => ({ label: PARTS[key][0], slot: PARTS[key][1], value: parts[key] }));

export const costShares = (parts: CostParts) => shares(parts);
export const tokenShares = (usages: Array<PricedRequest['usage']>) => shares(tokenParts(usages));

export const contextShares = (parts: Composition): Share[] => [
  { label: 'Instructions', slot: 1, value: parts.system },
  { label: 'Tool definitions', slot: 2, value: parts.tools },
  { label: 'What you typed', slot: 3, value: parts.user },
  { label: 'What the model wrote', slot: 4, value: parts.model },
  { label: 'Tool results', slot: 5, value: parts.results },
];

export function timeShares(requests: PricedRequest[]): Share[] {
  const time = splitTime(requests);
  return [
    { label: 'Waiting for a response', slot: 'wait', value: time.waiting },
    { label: 'Model responding', slot: 'stream', value: time.responding },
    { label: 'Tools, you and idle time', slot: 'idle', value: time.between },
  ];
}
