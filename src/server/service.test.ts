import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Keep, ServiceState } from '../shared/contracts.js';
import { createDashboardServer } from './dashboard.js';
import { createServiceProxy, type ServiceProxy } from './proxy.js';
import { Storage } from './storage.js';

let storage: Storage;
let upstream: Server;
let proxy: ServiceProxy;
let keep: Keep;
let paths: string[];
let base: string;
const portOf = (server: { address(): unknown }) => (server.address() as AddressInfo).port;

beforeEach(async () => {
  storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-service-')));
  paths = [];
  keep = 'content';
  upstream = createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    req.resume().on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        '{"content":[{"type":"text","text":"Hello"}],"usage":{"input_tokens":5,"output_tokens":2}}',
      );
    });
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  proxy = open();
  await once(proxy, 'listening');
  base = `http://127.0.0.1:${portOf(proxy)}`;
});
afterEach(async () => {
  await close(proxy);
  storage.db.close();
  upstream.close();
  upstream.closeAllConnections();
});

const open = (quietMs = 0) =>
  createServiceProxy({
    storage,
    port: 0,
    quietMs,
    keep: () => keep,
    route: (id) =>
      ({ claude: 1, codex: 1 })[id]
        ? {
            id,
            label: id === 'claude' ? 'Claude Code' : 'Codex',
            upstream: `http://127.0.0.1:${portOf(upstream)}${id === 'codex' ? '/v1' : ''}`,
            reports: id === 'claude' ? { id: 'claude-desktop', label: 'Desktop' } : undefined,
            sessionHeader: id === 'claude' ? 'x-claude-code-session-id' : 'session-id',
          }
        : null,
  });
async function close(server: ServiceProxy) {
  server.close();
  server.closeAllConnections();
  await server.finish();
}
const ask = (session: string | null, text: string, init: RequestInit = {}) =>
  fetch(`${base}/claude/v1/messages?beta=true`, {
    method: 'POST',
    headers: session ? { 'x-claude-code-session-id': session } : {},
    body: JSON.stringify({ model: 'claude-x', messages: [{ role: 'user', content: text }] }),
    ...init,
  }).then(async (res) => {
    await res.text();
    return res.status;
  });
const sessions = () => storage.listSessions({ limit: 50 });
const settled = (count: number) =>
  vi.waitFor(() => {
    const all = sessions().flatMap(({ id }) => storage.listRequests(id));
    expect(all.filter((item) => item.lifecycle === 'completed')).toHaveLength(count);
  });

describe('the service proxy', () => {
  it('gives each session of each client its own recording', async () => {
    await Promise.all([
      ask('one', 'Fix the login page'),
      ask('two', 'Write the changelog'),
      ask('one', 'Fix the login page'),
      fetch(`${base}/codex/v1/responses`, {
        method: 'POST',
        headers: { 'session-id': 'one' },
        body: '{"model":"gpt-x","input":"Add a test"}',
      }).then((res) => res.text()),
    ]);
    await settled(4);
    const found = sessions();
    expect(found.map(({ client, requestCount }) => `${client} ${requestCount}`).sort()).toEqual([
      'claude 1',
      'claude 2',
      'codex 1',
    ]);
    expect(paths).toContain('POST /v1/messages?beta=true');
    expect(paths).toContain('POST /v1/responses');
    expect(proxy.live()).toBe(3);
  });

  it('ends a quiet session, and continues it when the client resumes', async () => {
    await ask('one', 'Fix the login page');
    await settled(1);
    await vi.waitFor(() => {
      proxy.sweep();
      expect(sessions()[0].state).toBe('completed');
    });
    const [ended] = sessions();
    expect(ended.endedAt).toBe(storage.listRequests(ended.id)[0].completedAt);
    expect(ended.title).toBe('Fix the login page');
    await ask('one', 'And the logout page');
    await settled(2);
    const [again, ...rest] = sessions();
    expect(rest).toEqual([]);
    expect(again).toMatchObject({
      id: ended.id,
      state: 'streaming',
      endedAt: null,
      requestCount: 2,
    });
    expect(again.title).toBe('Fix the login page');
    expect(storage.listRequests(again.id).map(({ sequence }) => sequence)).toEqual([1, 2]);
    expect(storage.isRecording(again.id)).toBe(true);
  });

  it('continues a session after PaaLog itself restarted', async () => {
    await ask('one', 'Fix the login page');
    await settled(1);
    await close(proxy);
    proxy = open();
    await once(proxy, 'listening');
    base = `http://127.0.0.1:${portOf(proxy)}`;
    await ask('one', 'More');
    await settled(2);
    expect(sessions()).toHaveLength(1);
  });

  it('forwards checks without recording them', async () => {
    expect((await fetch(`${base}/claude/api/hello`, { method: 'HEAD' })).status).toBe(200);
    expect(await ask(null, 'No session ID')).toBe(200);
    await settled(1);
    expect(paths).toContain('HEAD /api/hello');
    expect(sessions()).toHaveLength(1);
  });

  it('keeps less when asked to, also for sessions that are open', async () => {
    await ask('one', 'Secret plan');
    keep = 'metadata';
    await ask('one', 'Hidden words');
    await settled(2);
    keep = 'nothing';
    expect(await ask('one', 'Not even this')).toBe(200);
    await new Promise((done) => setTimeout(done, 50));
    const [session] = sessions();
    expect(session.requestCount).toBe(2);
    const stored = storage
      .listRequests(session.id)
      .map(({ id }) => JSON.stringify(storage.getRequest(id)!.content));
    expect(stored[0]).toContain('Secret plan');
    expect(stored[1]).not.toContain('Hidden words');
  });

  it('refuses web pages, other hosts and unknown clients', async () => {
    expect(await ask('one', 'x', { headers: { origin: 'https://evil.example' } })).toBe(403);
    expect((await fetch(`${base}/other/v1/messages`)).status).toBe(404);
    expect((await fetch(`${base}/`)).status).toBe(404);
    const status = await new Promise((done) =>
      request(`${base}/claude/v1/models`, { headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        done(res.statusCode);
      }).end(),
    );
    expect(status).toBe(403);
    expect(paths).toEqual([]);
    expect(sessions()).toEqual([]);
  });

  it('keeps forwarding when a session cannot be stored', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(storage, 'createSession').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(await ask('one', 'x')).toBe(200);
    expect(log).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});

describe('reports from the Claude desktop app', () => {
  const T0 = Date.parse('2026-12-24T10:00:00.000Z');
  const event = (name: string, at: number, fields: Record<string, string | number>) => ({
    attributes: Object.entries({
      'event.name': name,
      'event.timestamp': new Date(T0 + at).toISOString(),
      'session.id': 'desk',
      model: 'claude-x',
      query_source: 'sdk',
      ...fields,
    }).map(([key, value]) => ({
      key,
      value: typeof value === 'number' ? { doubleValue: value } : { stringValue: value },
    })),
  });
  const report = (events: unknown[], service = 'claude-code-desktop', init: RequestInit = {}) =>
    fetch(`${base}/claude/telemetry`, {
      method: 'POST',
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
            scopeLogs: [{ logRecords: events }],
          },
        ],
      }),
      ...init,
    }).then(({ status }) => status);
  const asked = (id: string, at: number, content: string) =>
    event('api_request_body', at, {
      request_body_id: id,
      body: JSON.stringify({
        model: 'claude-x',
        messages: [{ role: 'user', content }],
        tools: [{ name: 'Bash' }],
      }),
    });
  const answered = (id: string, at: number) =>
    event('api_response_body', at, {
      request_body_id: id,
      body: '{"type":"message","role":"assistant","content":[{"type":"text","text":"Done"}],"usage":{"input_tokens":5,"output_tokens":2}}',
    });

  it('become a recording with their own times, tokens and text', async () => {
    const batch = [
      asked('r1', 0, 'Fix the login page'),
      event('api_request', 900, { ttft_ms: 250, duration_ms: 900 }),
      answered('r1', 900),
    ];
    expect(await report(batch)).toBe(200);
    // Sent again because the first acknowledgement got lost.
    expect(await report(batch)).toBe(200);
    await settled(1);
    const [session, ...rest] = sessions();
    expect(rest).toEqual([]);
    expect(session).toMatchObject({
      client: 'claude-desktop',
      title: 'Fix the login page',
      tokens: { input: 5, output: 2 },
    });
    expect(storage.listRequests(session.id)[0]).toMatchObject({
      startedAt: new Date(T0).toISOString(),
      completedAt: new Date(T0 + 900).toISOString(),
      durationMs: 900,
      firstContentMs: 250,
      timeToHeadersMs: null,
      statusCode: 200,
      captureComplete: true,
      network: null,
    });
    expect(paths).toEqual([]);
  });

  it('show failed, cancelled and shortened requests as what they are', async () => {
    await report([asked('r1', 0, 'One')]);
    await vi.waitFor(() => expect(sessions()[0].state).toBe('streaming'));
    await report([
      event('api_error', 100, { error: 'Overloaded', status_code: 529 }),
      asked('r2', 200, 'One'),
      event('api_request', 300, { request_status: 'cancelled' }),
      event('api_request_body', 400, {
        request_body_id: 'r3',
        body: '{"model":"claude-x","mess',
        body_truncated: 'true',
      }),
      answered('r3', 500),
    ]);
    await settled(1);
    const requests = storage.listRequests(sessions()[0].id);
    expect(requests.map(({ lifecycle, statusCode }) => [lifecycle, statusCode])).toEqual([
      ['failed', 529],
      ['interrupted', null],
      ['completed', 200],
    ]);
    expect(requests[2].captureWarning).toContain('shortened');
  });

  it('skips clients that already send through PaaLog, and everything while paused', async () => {
    await report([asked('r1', 0, 'Terminal'), answered('r1', 10)], 'claude-code');
    keep = 'nothing';
    await report([asked('r2', 0, 'Paused'), answered('r2', 10)]);
    await new Promise((done) => setTimeout(done, 50));
    expect(sessions()).toEqual([]);
  });

  it('are refused from web pages and when they make no sense', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const evil = { headers: { origin: 'https://evil.example' } };
    expect(await report([asked('r1', 0, 'x')], undefined, evil)).toBe(403);
    await report([], undefined, { body: 'nonsense' });
    await report([], undefined, { body: '{"resourceLogs":[{"scopeLogs":[null]},3]}' });
    expect(await ask('one', 'Still forwarding')).toBe(200);
    await settled(1);
    expect(sessions()).toHaveLength(1);
  });
});

describe('the dashboard of a service', () => {
  const state: ServiceState = { keep: 'content', clients: [], live: 0, startsAtLogin: false };
  async function dashboard(service: boolean) {
    const connect = vi.fn((id: string) => {
      if (id !== 'claude') throw new Error('Not that one');
    });
    const setKeep = vi.fn();
    const server = createDashboardServer({
      storage,
      port: 0,
      status: { mode: service ? 'always' : 'history', capture: null },
      service: service ? { state: () => state, connect, disconnect: vi.fn(), setKeep } : undefined,
    });
    await once(server, 'listening');
    const url = `http://127.0.0.1:${portOf(server)}/api/v1`;
    const post = (path: string, headers: Record<string, string>, body?: unknown) =>
      fetch(url + path, { method: 'POST', headers, body: body ? JSON.stringify(body) : undefined });
    const token = { 'x-paalog-bootstrap-token': server.bootstrapToken };
    const cookie = (await post('/auth/bootstrap', token)).headers.get('set-cookie')!.split(';')[0];
    return { server, url, post, token, cookie, connect, setKeep };
  }

  it('connects clients only for the signed-in page', async () => {
    const { server, post, cookie, connect, setKeep } = await dashboard(true);
    expect((await post('/clients/claude', {}, { connected: true })).status).toBe(401);
    const evil = { cookie, origin: 'https://evil.example' };
    expect((await post('/clients/claude', evil, { connected: true })).status).toBe(403);
    expect(connect).not.toHaveBeenCalled();
    const done = await post('/clients/claude', { cookie }, { connected: true });
    expect(await done.json()).toMatchObject({ mode: 'always', service: state });
    const failed = await post('/clients/codex', { cookie }, { connected: true });
    expect([failed.status, await failed.json()]).toEqual([409, { error: 'Not that one' }]);
    expect((await post('/service', { cookie }, { keep: 'everything' })).status).toBe(400);
    expect((await post('/service', { cookie }, { keep: 'nothing' })).status).toBe(200);
    expect(setKeep).toHaveBeenCalledWith('nothing');
    server.close();
    server.closeAllConnections();
  });

  it('hands a one-time link to other PaaLog commands, and has no clients when not a service', async () => {
    const { server, post, token, cookie } = await dashboard(false);
    expect((await post('/auth/launch', {})).status).toBe(401);
    const { token: once } = (await (await post('/auth/launch', token)).json()) as { token: string };
    const use = () => post('/auth/bootstrap', { 'x-paalog-bootstrap-token': once });
    expect([(await use()).status, (await use()).status]).toEqual([200, 401]);
    expect((await post('/clients/claude', { cookie }, { connected: true })).status).toBe(409);
    server.close();
    server.closeAllConnections();
  });
});
