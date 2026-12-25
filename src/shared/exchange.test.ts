import { describe, expect, it } from 'vitest';
import { exchangeHash, exchangeSummary, parseExchange } from './exchange.js';

const session = {
  id: 'ses_external',
  name: 'Exported',
  source: 'demo',
  state: 'completed',
  provider: 'fixture',
  model: null,
  captureMode: 'content',
  tags: ['synthetic'],
  outcome: null,
  createdAt: '2026-10-24T18:00:00.000Z',
  endedAt: '2026-10-24T18:01:00.000Z',
  requestCount: 1,
  errorCount: 0,
  durationMs: 1000,
  usageCoverage: { known: 0, total: 1 },
} as const;
const request = {
  id: 'req_external',
  sessionId: 'ses_external',
  sequence: 1,
  method: 'POST',
  route: '/v1/test',
  protocol: 'fixture',
  model: null,
  statusCode: 200,
  lifecycle: 'completed',
  startedAt: '2026-10-24T18:00:00.000Z',
  completedAt: '2026-10-24T18:01:00.000Z',
  timeToHeadersMs: 10,
  firstContentMs: 20,
  durationMs: 1000,
  requestBytes: 10,
  responseBytes: 20,
  captureComplete: true,
  captureWarning: null,
  usage: null,
} as const;

function valid() {
  return {
    schema: 'paalog.exchange/v1',
    generator: 'test',
    exportedAt: '2026-10-24T18:02:00.000Z',
    profile: 'content',
    session,
    requests: [request],
    diagnostics: [],
    content: [
      {
        requestId: request.id,
        direction: 'response',
        role: 'assistant',
        kind: 'text',
        text: 'hello',
        bytes: 5,
      },
    ],
  };
}

describe('exchange validation', () => {
  it('validates references and returns stable summary/hash', () => {
    const exchange = parseExchange(valid());
    expect(exchangeSummary(exchange).requestCount).toBe(1);
    expect(exchangeHash(exchange)).toHaveLength(64);
    expect(exchangeHash(exchange)).toBe(exchangeHash(parseExchange(valid())));
  });
  it('rejects content pointing at an unknown request', () => {
    expect(() =>
      parseExchange({ ...valid(), content: [{ ...valid().content![0], requestId: 'missing' }] }),
    ).toThrow(/unknown request/i);
  });
});
