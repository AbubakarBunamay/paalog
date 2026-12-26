import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildExport } from './exporter.js';
import { estimateSessionCost } from './pricing.js';
import { createCaptureProxy } from './proxy.js';
import { Storage } from './storage.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

async function setup(
  handler: RequestListener,
  options: { captureMode?: 'content' | 'metadata'; path?: string } = {},
) {
  const upstream = createServer(handler).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-proxy-')));
  const proxy = createCaptureProxy({
    storage,
    port: 0,
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}${options.path ?? '/v1'}`,
    sessionName: 'Test',
    captureMode: options.captureMode ?? 'content',
    autoTitle: true,
  });
  await once(proxy, 'listening');
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    const closed = new Promise((resolve) => proxy.close(resolve));
    proxy.closeAllConnections();
    await closed;
    await proxy.finish();
  };
  cleanups.push(async () => {
    await stop();
    storage.db.close();
    upstream.close();
    upstream.closeAllConnections();
  });
  const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  return {
    storage,
    proxy,
    stop,
    base,
    post: (body: unknown, init: RequestInit = {}) =>
      fetch(`${base}/v1/messages`, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        ...init,
      }),
    requests: () => storage.listRequests(proxy.sessionId),
  };
}

const PROMPT = { model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'Say hello' }] };
const ANSWER = {
  content: [{ type: 'text', text: 'Hello there' }],
  usage: { input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 2 },
};
const answer: RequestListener = (req, res) => {
  req.resume().on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ANSWER));
  });
};

describe('forwarding', () => {
  it('sends bodies past the observation limit in full and marks the record incomplete', async () => {
    let received = 0;
    const test = await setup((req, res) => {
      req.on('data', (chunk: Buffer) => (received += chunk.length));
      req.on('end', () => res.end('{}'));
    });
    const body = 'x'.repeat(2 * 1024 * 1024 + 1);
    expect((await test.post(body)).status).toBe(200);
    await test.stop();
    expect(received).toBe(body.length);
    const [stored] = test.requests();
    expect(stored.requestBytes).toBe(body.length);
    expect(stored.captureComplete).toBe(false);
    expect(stored.captureWarning).toContain('observation limit');
  });

  it.each([
    ['JSON', 'application/json', JSON.stringify({ ...ANSWER, model: 'claude-opus-5-6-20261101' })],
    [
      'a stream',
      'text/event-stream',
      `data: ${JSON.stringify({ type: 'message_start', message: { ...ANSWER, model: 'claude-opus-5-6-20261101' } })}\n\n`,
    ],
  ])(
    'prices a request too long to read by the model that answered in %s',
    async (_, type, body) => {
      const test = await setup((req, res) => {
        req.resume().on('end', () => {
          res.writeHead(200, { 'content-type': type });
          res.end(body);
        });
      });
      const long = {
        ...PROMPT,
        messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }],
      };
      await (await test.post(long)).text();
      await test.stop();
      const requests = test.requests();
      expect(requests[0]).toMatchObject({
        model: 'claude-opus-5-6-20261101',
        captureComplete: false,
      });
      expect(estimateSessionCost(requests)).toMatchObject({ knownRequests: 1, unknownModels: [] });
    },
  );

  it('keeps the model that was asked for when the answer names another', async () => {
    const test = await setup((req, res) => {
      req.resume().on('end', () => res.end(JSON.stringify({ ...ANSWER, model: 'other' })));
    });
    await (await test.post(PROMPT)).text();
    await test.stop();
    expect(test.requests()[0].model).toBe('claude-opus-5-6');
  });

  it.each([
    ['gzip', gzipSync],
    ['br', brotliCompressSync],
    ['zstd', zstdCompressSync],
  ] as const)('passes %s through unchanged and still reads it', async (encoding, compress) => {
    const bytes = compress(JSON.stringify(ANSWER));
    const test = await setup((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding });
      res.end(bytes);
    });
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      request(`${test.base}/v1/messages`, { method: 'POST' }, (res) => {
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      })
        .on('error', reject)
        .end(JSON.stringify(PROMPT));
    });
    expect(raw.equals(bytes)).toBe(true);
    await test.stop();
    expect(test.requests()[0]).toMatchObject({
      usage: { input: 25, cacheRead: 20, output: 2 },
      summary: 'Hello there',
      captureWarning: null,
    });
  });

  it('delivers the first chunk before the upstream finishes', async () => {
    let finish = () => {};
    const test = await setup((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"n":1}\n\n');
      finish = () => res.end();
    });
    const reader = (await test.post(PROMPT)).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"n":1');
    expect(test.requests()[0].lifecycle).toBe('streaming');
    finish();
    expect((await reader.read()).done).toBe(true);
  });

  it('keeps repeated headers apart and drops hop-by-hop ones', async () => {
    let seen: IncomingHttpHeaders = {};
    const test = await setup((req, res) => {
      seen = req.headers;
      res.setHeader('set-cookie', ['a=1', 'b=2']);
      res.end('{}');
    });
    const cookies = await new Promise((resolve) => {
      request(
        `${test.base}/v1/messages`,
        { method: 'POST', headers: { connection: 'x-private', 'x-private': '1', 'x-kept': '1' } },
        (res) => resolve(res.resume().headers['set-cookie']),
      ).end('{}');
    });
    expect(cookies).toEqual(['a=1', 'b=2']);
    expect(seen['x-private']).toBeUndefined();
    expect(seen['x-kept']).toBe('1');
  });

  it('does not repeat a version segment that both sides include', async () => {
    let path = '';
    const test = await setup((req, res) => {
      path = req.url!;
      res.end('{}');
    });
    await test.post(PROMPT);
    expect(path).toBe('/v1/messages');
  });

  it('refuses web pages and foreign Host headers', async () => {
    const test = await setup(answer);
    expect((await test.post(PROMPT, { headers: { origin: 'https://evil.test' } })).status).toBe(
      403,
    );
    const status = await new Promise((resolve) => {
      request(
        `${test.base}/v1/messages`,
        { method: 'POST', headers: { host: 'evil.test' } },
        (res) => resolve(res.resume().statusCode),
      ).end('{}');
    });
    expect(status).toBe(403);
    expect(test.requests()).toHaveLength(0);
  });

  it('keeps forwarding when storage fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const test = await setup(answer);
    for (const method of ['createRequest', 'updateSessionState'] as const)
      vi.spyOn(test.storage, method).mockImplementation(() => {
        throw new Error('disk full');
      });
    expect(await (await test.post(PROMPT)).json()).toEqual(ANSWER);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('answers 502 when the upstream is unreachable', async () => {
    const test = await setup((req) => void req.socket.destroy());
    expect((await test.post(PROMPT)).status).toBe(502);
    await test.stop();
    expect(test.requests()[0].lifecycle).toBe('failed');
  });
});

describe('interruption', () => {
  it('says why an upstream could not be reached', async () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-down-')));
    const gone = createServer().listen(0, '127.0.0.1');
    await once(gone, 'listening');
    const { port } = gone.address() as AddressInfo;
    await new Promise((resolve) => gone.close(resolve));
    const proxy = createCaptureProxy({
      storage,
      port: 0,
      upstream: `http://localhost:${port}`,
      sessionName: 'Test',
      captureMode: 'content',
      autoTitle: true,
    });
    await once(proxy, 'listening');
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/messages`;
    const response = await fetch(url, { method: 'POST', body: '{}' });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain('ECONNREFUSED');
    proxy.close();
    proxy.closeAllConnections();
    await proxy.finish();
    storage.db.close();
  });

  it('relays a refusal that arrives before the body was read', async () => {
    const test = await setup((_req, res) => {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"Too large"}}');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    for (let round = 0; round < 3; round++) {
      const status = await new Promise((resolve, reject) => {
        const req = request(`${test.base}/v1/messages`, { method: 'POST' }, (res) => {
          resolve(res.resume().statusCode);
        });
        req.on('error', reject);
        req.end(Buffer.alloc(20 * 1024 * 1024, 'x'));
      });
      expect(status).toBe(413);
    }
  });

  it('cancels the upstream call and keeps the partial response when a client leaves', async () => {
    let cancelled = () => {};
    const upstreamClosed = new Promise<void>((resolve) => (cancelled = resolve));
    const test = await setup((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const block = { type: 'content_block_delta', index: 0 };
      res.write(
        `data: ${JSON.stringify({ ...block, delta: { type: 'text_delta', text: 'Partial' } })}\n\n`,
      );
      res.on('close', cancelled);
    });
    const abort = new AbortController();
    const response = await test.post(PROMPT, { signal: abort.signal });
    await response.body!.getReader().read();
    abort.abort();
    await upstreamClosed;
    await test.stop();
    const [stored] = test.requests();
    expect(stored).toMatchObject({ lifecycle: 'interrupted', summary: 'Partial' });
    expect(test.storage.getSession(test.proxy.sessionId)?.state).toBe('interrupted');
  });

  it('stops cleanly while a response is still streaming', async () => {
    const test = await setup((req, res) => {
      req.resume();
      res.write('data: {}\n\n');
    });
    const response = await test.post(PROMPT);
    await test.stop();
    await expect(response.text()).rejects.toThrow();
    expect(test.requests()[0].lifecycle).toBe('interrupted');
  });
});

describe('recording', () => {
  it('derives nothing from text that redaction removed', async () => {
    const test = await setup((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      const input = { password: 'hunter2secret' };
      res.end(JSON.stringify({ content: [{ type: 'tool_use', name: 'login', input }] }));
    });
    const content = `Connect to postgres://admin:${'pa55'.repeat(12)}@db.example/x please`;
    await test.post({ messages: [{ role: 'user', content }] });
    await test.stop();
    const everything = JSON.stringify(
      ['sessions', 'requests', 'content_blocks', 'events', 'diagnostics', 'tool_calls'].map(
        (table) => test.storage.db.prepare(`SELECT * FROM ${table}`).all(),
      ),
    );
    expect(everything).not.toMatch(/hunter2|pa55/);
    expect(everything).toContain('login');
  });

  it('finishes a record whose response has an unexpected shape', async () => {
    const test = await setup((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"tool_calls":[null]}}]}\n\ndata: {"choices":7}\n\n');
    });
    await fetch(`${test.base}/v1/chat/completions`, { method: 'POST', body: '{"messages":[]}' });
    await test.stop();
    expect(test.requests()[0]).toMatchObject({ lifecycle: 'completed', statusCode: 200 });
  });

  it('replaces a title taken from a client housekeeping request', async () => {
    const test = await setup(answer);
    const tools = [{ name: 'read', description: '', input_schema: {} }];
    const say = (content: string) => ({ messages: [{ role: 'user', content }] });
    const title = () => test.storage.getSession(test.proxy.sessionId)?.title;
    await test.post(say('Generate a title'));
    await vi.waitFor(() => expect(title()).toBe('Generate a title'));
    await test.post({ ...say('Fix the parser'), tools });
    await vi.waitFor(() => expect(title()).toBe('Fix the parser'));
    await test.post({ ...say('And the docs'), tools });
    await test.stop();
    expect(title()).toBe('Fix the parser');
    expect(test.storage.listSessions({ q: 'the docs' })).toHaveLength(1);
    expect(test.storage.searchRequests(test.proxy.sessionId, 'the docs')).toEqual([3]);
  });

  it('keeps a name chosen before the first request', async () => {
    const test = await setup(answer);
    test.storage.updateSession(test.proxy.sessionId, { name: 'My experiment' });
    await test.post(PROMPT);
    await test.stop();
    expect(test.storage.getSession(test.proxy.sessionId)).toMatchObject({
      name: 'My experiment',
      title: null,
    });
  });

  it('titles the session, runs the rules and closes it', async () => {
    const test = await setup((req, res) => {
      req.resume();
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"Slow down"}}');
    });
    for (let i = 0; i < 3; i++) await test.post(PROMPT);
    await test.stop();
    expect(test.storage.getSession(test.proxy.sessionId)).toMatchObject({
      title: 'Say hello',
      model: 'claude-opus-5-6',
      state: 'failed',
      errorCount: 3,
    });
    expect(test.requests()[0].summary).toBe('Slow down');
    expect(test.storage.listDiagnostics(test.proxy.sessionId)[0].ruleId).toBe(
      'repeated-request-failure/v1',
    );
  });

  it('stores nothing derived from bodies in metadata mode', async () => {
    const test = await setup(answer, { captureMode: 'metadata' });
    await test.post(PROMPT);
    await test.stop();
    expect(test.requests()[0].usage?.output).toBe(2);
    const tables = [
      'sessions',
      'requests',
      'content_blocks',
      'events',
      'diagnostics',
      'tool_calls',
    ];
    const everything = JSON.stringify(
      tables.map((table) => test.storage.db.prepare(`SELECT * FROM ${table}`).all()),
    );
    expect(everything).not.toMatch(/Say hello|Hello there/);
  });

  it('never stores request credentials', async () => {
    const test = await setup(answer);
    await test.post(PROMPT, {
      headers: { 'x-api-key': 'test-key-value', cookie: 'c=cookie-value' },
    });
    await test.stop();
    const tables = ['sessions', 'requests', 'content_blocks', 'events'];
    const everything = JSON.stringify(
      tables.map((table) => test.storage.db.prepare(`SELECT * FROM ${table}`).all()),
    );
    expect(everything).not.toMatch(/test-key-value|cookie-value/);
  });

  it('leaves no session behind when nothing was captured', async () => {
    const test = await setup(answer);
    await test.stop();
    expect(test.storage.listSessions()).toHaveLength(0);
  });
});

describe('addresses', () => {
  it('records both ends of a connection, and when it is used again', async () => {
    const test = await setup(answer, { captureMode: 'metadata' });
    await (await test.post(PROMPT)).text();
    await (await test.post(PROMPT)).text();
    await test.stop();
    const [first, second] = test.requests().map((request) => request.network!);
    expect(first).toMatchObject({
      listener: test.base.replace('http://', ''),
      client: expect.stringMatching(/^127\.0\.0\.1:\d+$/),
      reused: false,
      tls: null,
    });
    expect(first.server).toBe(first.origin.replace('http://', ''));
    expect(first.connectMs).toBeGreaterThanOrEqual(0);
    expect(second).toMatchObject({ server: first.server, reused: true, connectMs: null });
  });
  it('leaves out query strings, which can carry keys, and stays out of exports', async () => {
    const test = await setup(answer);
    await (
      await fetch(`${test.base}/v1/messages?key=QUERY-SECRET`, {
        method: 'POST',
        body: JSON.stringify(PROMPT),
      })
    ).text();
    await test.stop();
    const [stored] = test.requests();
    expect(stored.network).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain('QUERY-SECRET');
    for (const profile of ['summary', 'content'] as const)
      expect(
        JSON.stringify(buildExport(test.storage, test.proxy.sessionId, profile)),
      ).not.toContain(stored.network!.client!);
  });
  it('says so when a provider never answered', async () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-proxy-')));
    const proxy = createCaptureProxy({
      storage,
      port: 0,
      upstream: 'http://127.0.0.1:1',
      sessionName: 'Test',
      captureMode: 'content',
    });
    await once(proxy, 'listening');
    cleanups.push(() => storage.db.close());
    const { port } = proxy.address() as AddressInfo;
    expect((await fetch(`http://127.0.0.1:${port}/v1/models`)).status).toBe(502);
    await new Promise((resolve) => {
      proxy.close(resolve);
      proxy.closeAllConnections();
    });
    await proxy.finish();
    expect(storage.listRequests(proxy.sessionId)[0].network).toMatchObject({
      origin: 'http://127.0.0.1:1',
      server: null,
    });
    const { requests, diagnostics } = buildExport(storage, proxy.sessionId, 'summary')!;
    expect(requests[0].captureWarning).toContain('ECONNREFUSED');
    expect(JSON.stringify([requests, diagnostics])).not.toContain('127.0.0.1');
  });
});

describe('unusual traffic', () => {
  it('forwards a chunked body on any method', async () => {
    const seen: string[] = [];
    const { base } = await setup((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push(`${req.method} ${body}`);
        res.end('{}');
      });
    });
    const status = await new Promise((done, fail) => {
      const req = request(`${base}/v1/files`, {
        method: 'DELETE',
        headers: { 'transfer-encoding': 'chunked' },
      });
      req.on('response', (res) => done(res.resume().statusCode)).on('error', fail);
      req.write('{"id":');
      req.end('1}');
    });
    expect(status).toBe(200);
    expect(seen).toEqual(['DELETE {"id":1}']);
  });

  it('finishes the record of JSON nested too deeply to read, without its secrets', async () => {
    const { post, stop, requests, storage } = await setup(answer);
    const deep = `${'['.repeat(20_000)}{"password":"hunter2secret"}${']'.repeat(20_000)}`;
    await (await post(`{"model":"m","messages":${deep}}`)).text();
    await stop();
    expect(requests()).toMatchObject([{ lifecycle: 'completed' }]);
    expect(JSON.stringify(storage.getRequest(requests()[0].id))).not.toContain('hunter2secret');
  });
});
