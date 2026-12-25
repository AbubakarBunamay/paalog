import { describe, expect, it } from 'vitest';
import type { Request } from '../shared/contracts.js';
import { analyzeSession, diagnose } from './analysis.js';

const request = (sequence: number, overrides: Partial<Request> = {}): Request => ({
  id: `r${sequence}`,
  sessionId: 'session',
  sequence,
  method: 'POST',
  route: '/v1/messages',
  protocol: 'anthropic-messages',
  model: 'demo',
  statusCode: 200,
  lifecycle: 'completed',
  startedAt: new Date().toISOString(),
  completedAt: new Date().toISOString(),
  timeToHeadersMs: 10,
  firstContentMs: 100,
  durationMs: 120,
  requestBytes: 10,
  responseBytes: 20,
  captureComplete: true,
  captureWarning: null,
  usage: { input: 1, output: 1 },
  ...overrides,
});
const rules = (findings: Array<{ ruleId: string }>) => findings.map((finding) => finding.ruleId);

/** A growing conversation in which every request resends all earlier turns. */
function conversation(rounds: Array<{ input: object; result: string }>) {
  const messages: object[] = [{ role: 'user', content: 'go' }];
  const requests: Request[] = [];
  const blocks = [];
  for (let index = 0; index <= rounds.length; index++) {
    const id = `r${index + 1}`;
    requests.push(request(index + 1));
    blocks.push({
      requestId: id,
      direction: 'request',
      kind: 'json',
      text: JSON.stringify({ messages }),
    });
    const round = rounds[index];
    if (!round) break;
    const call = { type: 'tool_use', id: `c${index}`, name: 'read', input: round.input };
    blocks.push({
      requestId: id,
      direction: 'response',
      kind: 'json',
      text: JSON.stringify({ content: [call] }),
    });
    messages.push(
      { role: 'assistant', content: [call] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: call.id, content: round.result }],
      },
    );
  }
  return analyzeSession(requests, blocks);
}

describe('metadata rules', () => {
  it('flags three matching failures, not two, and does not claim they are retries', () => {
    const failures = [1, 2, 3].map((n) => request(n, { lifecycle: 'failed', statusCode: 429 }));
    expect(diagnose(failures.slice(0, 2))).toEqual([]);
    const [finding] = diagnose(failures);
    expect(finding.ruleId).toBe('repeated-request-failure/v1');
    expect(finding.limitation).toMatch(/cannot prove/);
  });
  it('reports missing usage once per session and ignores unrecognized routes', () => {
    const findings = diagnose([
      request(1, { usage: null }),
      request(2, { usage: null }),
      request(3, { usage: null, protocol: 'unknown' }),
    ]);
    expect(rules(findings)).toEqual(['missing-usage/v1']);
    expect(findings[0].evidence).toEqual(['#1', '#2']);
  });
});

describe('content rules', () => {
  it('counts each call once however often history repeats it', () => {
    const { toolCalls, findings } = conversation([
      { input: { path: 'a' }, result: 'x' },
      { input: { path: 'b' }, result: 'y' },
      { input: { path: 'c' }, result: 'z' },
    ]);
    expect(toolCalls).toHaveLength(3);
    expect(toolCalls[0]).toMatchObject({
      requestId: 'r1',
      resultRequestId: 'r2',
      resultText: 'x',
      certainty: 'explicit',
    });
    expect(findings).toEqual([]);
  });
  it('flags identical calls at the third occurrence', () => {
    const round = { input: { path: 'a' }, result: 'x' };
    expect(rules(conversation([round, round]).findings)).not.toContain('repeated-tool-call/v1');
    expect(rules(conversation([round, round, round]).findings)).toContain('repeated-tool-call/v1');
  });
  it('separates a large result from one that keeps being resent, and reports growth', () => {
    const large = { input: { path: 'log' }, result: 'x'.repeat(21 * 1024) };
    const small = (path: string) => ({ input: { path }, result: 'ok' });
    expect(rules(conversation([large]).findings)).toEqual([
      'large-tool-result/v1',
      'context-growth/v1',
    ]);
    expect(rules(conversation([large, small('a'), small('b')]).findings)).toContain(
      'repeated-large-context/v1',
    );
  });
  it('keeps results whose call was never seen', () => {
    const { toolCalls } = analyzeSession(
      [request(1)],
      [
        {
          requestId: 'r1',
          direction: 'request',
          kind: 'json',
          text: JSON.stringify({
            messages: [
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'z', content: '1' }] },
            ],
          }),
        },
      ],
    );
    expect(toolCalls[0]).toMatchObject({ certainty: 'orphan', name: 'unknown tool' });
  });
});
