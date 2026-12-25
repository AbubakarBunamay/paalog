import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { money } from '../shared/format.js';
import { seedDemo } from './demo.js';
import { buildExport, withoutAddresses } from './exporter.js';
import { estimateSessionCost } from './pricing.js';
import { Storage } from './storage.js';
import { renderHtmlReport } from './report.js';

describe('HTML export report', () => {
  it('escapes retained content and produces a script-free report', () => {
    const html = renderHtmlReport({
      generator: 'test',
      exportedAt: '2026-10-24T18:00:00.000Z',
      profile: 'content',
      snapshotHash: 'abc',
      session: {
        id: 'ses',
        name: '<session>',
        source: 'capture',
        endedAt: null,
        tags: [],
        outcome: null,
        state: 'completed',
        provider: 'fixture',
        model: null,
        createdAt: '2026-10-24T18:00:00.000Z',
        requestCount: 1,
        errorCount: 0,
        captureMode: 'content',
      },
      requests: [
        {
          id: 'req',
          sessionId: 'ses',
          startedAt: '2026-10-24T18:00:00.000Z',
          completedAt: null,
          timeToHeadersMs: null,
          firstContentMs: null,
          captureComplete: true,
          usage: null,
          sequence: 1,
          method: 'POST',
          route: '/v1/test',
          protocol: 'fixture',
          statusCode: 200,
          lifecycle: 'completed',
          durationMs: 1,
          requestBytes: 1,
          responseBytes: 2,
          captureWarning: null,
        },
      ],
      diagnostics: [],
      content: [
        {
          requestId: 'req',
          direction: 'response',
          role: 'assistant',
          kind: 'text',
          text: '<script>alert(1)</script>',
          bytes: 25,
        },
      ],
    });
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<script>');
  });

  const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-report-')));
  seedDemo(storage);
  const session = storage.listSessions({ q: 'Date fix, small' })[0];
  const report = (profile: 'summary' | 'content') =>
    renderHtmlReport(buildExport(storage, session.id, profile)!);

  it('draws every request and adds up the same cost as the dashboard', () => {
    const html = report('summary');
    const requests = storage.listRequests(session.id);
    expect(html.match(/<tr id="r\d+">/g)).toHaveLength(requests.length);
    expect(html.match(/<a href="#r\d+"><title>/g)).toHaveLength(requests.length);
    expect(html).toContain(money(estimateSessionCost(requests).amountMicros));
    expect(html).toContain('Prompts and responses left out');
    expect(html).not.toContain('invoice due date');
    expect(html).not.toMatch(/<script|src=|@import|url\(|https?:/);
  });
  it('reads as a conversation that repeats nothing', () => {
    const html = report('content');
    expect(html).toContain('Contains prompts and responses');
    expect(html.match(/<p class="words">The invoice due date test fails/g)).toHaveLength(1);
    expect(html.match(/<p class="words">I will run the tests first/g)).toHaveLength(1);
    // Every link leads somewhere in the file.
    const targets = new Set([...html.matchAll(/ id="([^"]+)"/g)].map(([, name]) => name));
    for (const [, name] of html.matchAll(/href="#([^"]+)"/g)) expect(targets).toContain(name);
  });
  it('repeats nothing when other requests come in between', () => {
    const file = buildExport(storage, session.id, 'content')!;
    const side = {
      ...file.requests[0],
      model: 'side',
    };
    const text = JSON.stringify({ messages: [{ role: 'user', content: 'Name this chat' }] });
    const mixed = {
      ...file,
      requests: file.requests.flatMap((request, index) => [
        { ...request, sequence: index * 2 + 1 },
        { ...side, id: `side${index}`, sequence: index * 2 + 2 },
      ]),
      content: [
        ...file.content!,
        ...file.requests.map((_, index) => ({
          requestId: `side${index}`,
          direction: 'request' as const,
          role: null,
          kind: 'request-body',
          text,
          bytes: text.length,
        })),
      ],
    };
    const html = renderHtmlReport(mixed);
    expect(html.match(/<p class="words">The invoice due date test fails/g)).toHaveLength(1);
    expect(html.match(/<p class="words">I will run the tests first/g)).toHaveLength(1);
    expect(html.match(/<summary>Instructions/g)).toHaveLength(1);
    expect(html).toContain('Name this chat');
  });
  it('keeps the addresses of connections out of messages', () => {
    for (const [message, left] of [
      ['connect ECONNREFUSED 10.0.0.7:443 - Local (10.0.0.2:0)', 'connect ECONNREFUSED'],
      ['connect EHOSTUNREACH fe80::1%eth0:443 - Local (fe80::aa%eth0:0)', 'connect EHOSTUNREACH'],
      [
        "altnames: IP: fd00::5 is not in the cert's list",
        "altnames: IP: [address] is not in the cert's list",
      ],
      ['to [2001:db8::1]:443 at 12:30:45', 'to [address] at 12:30:45'],
      ['via 2001:db8:1:2:3:4:5:6:443', 'via [address]'],
      ['std::string and 192.168.1.4', 'std::string and [address]'],
    ])
      expect(withoutAddresses(message)).toBe(left);
  });
  it('leaves an imported summary marked as having no text', () => {
    const file = JSON.parse(JSON.stringify(buildExport(storage, session.id, 'summary')));
    const copy = storage.getSession(storage.importExchange(file))!;
    expect(copy.captureMode).toBe('metadata');
    expect(storage.listDiagnostics(copy.id).length).toBeGreaterThan(0);
  });
});
