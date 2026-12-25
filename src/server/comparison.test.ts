import { describe, expect, it } from 'vitest';
import { compareSessions } from './comparison.js';
import type { Request, Session } from '../shared/contracts.js';

const session = (
  id: string,
  durationMs: number | null,
  requestCount: number,
  errorCount: number,
  known: number,
): Session => ({
  id,
  name: id,
  source: 'demo',
  state: 'completed',
  provider: 'fixture',
  model: null,
  captureMode: 'content',
  tags: [],
  outcome: null,
  createdAt: '2026-10-24T18:00:00.000Z',
  endedAt: '2026-10-24T18:01:00.000Z',
  requestCount,
  errorCount,
  durationMs,
  usageCoverage: { known, total: requestCount },
});
const requests: Request[] = [];

describe('session comparison', () => {
  it('calculates observed deltas and retains caveats', () => {
    const result = compareSessions(
      { session: session('a', 100, 2, 0, 1), requests },
      { session: session('b', 160, 3, 1, 2), requests },
    );
    expect(result.differences).toEqual({
      requestCount: 1,
      durationMs: 60,
      errorCount: 1,
      usageKnown: 1,
    });
    expect(result.caveats).toHaveLength(3);
  });
  it('keeps duration unknown when either side is unknown', () => {
    expect(
      compareSessions(
        { session: session('a', null, 1, 0, 0), requests },
        { session: session('b', 10, 1, 0, 0), requests },
      ).differences.durationMs,
    ).toBeNull();
  });
});
