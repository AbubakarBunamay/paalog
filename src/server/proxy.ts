import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Server as NetServer } from 'node:net';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { CaptureMode, Keep, Network, Request, Session } from '../shared/contracts.js';
import { latestPrompt, searchText, summarize, type RequestView } from '../shared/conversation.js';
import { now } from '../shared/utils.js';
import { detectProtocol, normalizeRequest, normalizeResponse } from './adapters.js';
import { ContentTracker, diagnose, viewsOf } from './analysis.js';
import { decodeBody } from './decode.js';
import {
  codexTarget,
  forwardHeaders,
  isLoopbackHost,
  joinUpstream,
  redactText,
  validateUpstream,
} from './proxy-utils.js';
import { TelemetryReader } from './telemetry.js';
import type { Storage } from './storage.js';

export const MAX_OBSERVATION_BYTES = 2 * 1024 * 1024;
/** Models can think for minutes without sending a byte, so only a long silence is a failure. */
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;

export type CaptureProxy = Server & {
  sessionId: string;
  /** Waits for in-flight records, then closes the session. Returns the requests it holds. */
  finish(): Promise<number>;
};

type Options = {
  storage: Storage;
  /** A port, or a listener that already holds one. */
  port: number | NetServer;
  upstream: string;
  sessionName: string;
  captureMode: CaptureMode;
  /** Name the session after its first prompt. */
  autoTitle?: boolean;
};

/** Keeps the first part of a body; everything still reaches the other side. */
class Observer {
  bytes = 0;
  private chunks: Buffer[] = [];
  private kept = 0;
  constructor(private readonly limit = MAX_OBSERVATION_BYTES) {}
  push(chunk: Buffer): void {
    this.bytes += chunk.length;
    if (this.kept >= this.limit) return;
    const part = chunk.subarray(0, this.limit - this.kept);
    this.chunks.push(part);
    this.kept += part.length;
  }
  get truncated(): boolean {
    return this.bytes > this.limit;
  }
  body(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export function createCaptureProxy(options: Options): CaptureProxy {
  validateUpstream(options.upstream);
  const recorder = new Recorder({
    storage: options.storage,
    name: options.sessionName,
    provider: validateUpstream(options.upstream).host,
    captureMode: options.captureMode,
    autoTitle: options.autoTitle,
  });
  const server = createHttpServer((req, res) => {
    try {
      const { upstream, target } = codexTarget(options.upstream, req.url ?? '/', req.headers);
      forward(req, res, upstream, recorder, target);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else reply(res, 400, error instanceof Error ? error.message : 'Request failed');
    }
  });
  server.on('upgrade', refuseUpgrade);
  if (typeof options.port === 'number') server.listen(options.port, '127.0.0.1');
  else server.listen(options.port);
  return Object.assign(server, {
    sessionId: recorder.sessionId,
    finish: () => recorder.finish(),
  });
}

/** `127.0.0.1:4318`, or `[::1]:4318`. */
function endpoint(address: string | undefined, port: number | undefined): string | null {
  if (!address || !port) return null;
  const plain = address.replace(/^::ffff:(?=\d+\.)/, '');
  return `${plain.includes(':') ? `[${plain}]` : plain}:${port}`;
}

/** Codex goes on over HTTP at once after a 426. It retries for ten seconds after other refusals. */
function refuseUpgrade(_req: IncomingMessage, socket: Duplex): void {
  socket.on('error', () => undefined);
  socket.end(
    'HTTP/1.1 426 Upgrade Required\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nPaaLog does not capture WebSocket connections. Configure the client to use HTTP.\n',
  );
}

const codeOf = (error: Error) => String((error as NodeJS.ErrnoException).code ?? '');

function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { type: 'paalog_proxy_error', message } }));
}

/** Web pages can reach loopback ports; none of them should reach a provider through this one. */
function refusedAtTheDoor(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.headers.origin || (req.headers['sec-fetch-site'] ?? 'none') !== 'none')
    reply(res, 403, 'Requests from web pages are not accepted by the capture listener');
  else if (!isLoopbackHost(req.headers.host))
    reply(res, 403, 'The capture listener only accepts loopback Host headers');
  else return false;
  return true;
}

function forward(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: string,
  recorder: Recorder | null,
  target: string,
): void {
  if (refusedAtTheDoor(req, res)) return;

  const url = joinUpstream(upstream, target);
  const network: Network = {
    origin: url.origin,
    client: endpoint(req.socket.remoteAddress, req.socket.remotePort),
    listener: endpoint(req.socket.localAddress, req.socket.localPort),
    server: null,
    tls: null,
    reused: false,
    connectMs: null,
  };
  const record =
    recorder?.start(req.method ?? 'GET', url.pathname, req.headers['content-encoding'], network) ??
    UNRECORDED;
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers = forwardHeaders(req.headers);
  // Node frames a body of unknown length by itself, except for methods that rarely have one.
  if (req.headers['transfer-encoding']) {
    delete headers['content-length'];
    headers['transfer-encoding'] = 'chunked';
  }
  const upstreamReq = send(url, { method: req.method, headers });
  let clientGone = false;
  let answered = false;

  upstreamReq.on('socket', (socket) => {
    const began = performance.now();
    const connected = () =>
      record.connected({
        ...network,
        server: endpoint(socket.remoteAddress, socket.remotePort),
        tls: (socket as Partial<TLSSocket>).getProtocol?.() ?? null,
        reused: upstreamReq.reusedSocket,
        connectMs: upstreamReq.reusedSocket ? null : Math.round(performance.now() - began),
      });
    if (upstreamReq.reusedSocket) connected();
    else socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', connected);
  });
  upstreamReq.setTimeout(IDLE_TIMEOUT_MS, () =>
    upstreamReq.destroy(new Error('Upstream sent nothing for 15 minutes')),
  );
  upstreamReq.on('error', (error) => {
    // Once a response has started, its own stream reports any failure. An upstream that refuses a
    // large body often resets the connection right after answering.
    if (clientGone || answered || res.headersSent) return;
    // Node tries every address of a name and reports their failure without a message.
    const reason = error.message || codeOf(error) || 'connection failed';
    const dropped = !req.complete && /^(EPIPE|ECONNRESET)$/.test(codeOf(error));
    const message = dropped
      ? `The upstream closed the connection while the request was being sent. It may have refused the request because of its size or credentials (${reason})`
      : `Could not reach the upstream: ${reason}`;
    reply(res, 502, message);
    record.end('failed', message);
  });
  // Let the rest of an upload drain, so the client gets to read the answer.
  upstreamReq.on('close', () => req.resume());
  upstreamReq.on('response', (upstreamRes) => {
    answered = true;
    record.headers(upstreamRes);
    res.writeHead(upstreamRes.statusCode ?? 502, forwardHeaders(upstreamRes.headers));
    // Send headers now: some clients time out if a slow first token holds them back.
    res.flushHeaders();
    upstreamRes.on('data', (chunk: Buffer) => {
      record.response.push(chunk);
      record.firstByte();
      if (!res.write(chunk)) {
        upstreamRes.pause();
        res.once('drain', () => upstreamRes.resume());
      }
    });
    upstreamRes.on('end', () => {
      res.end();
      // It answered without waiting for the whole request, so there is no use sending the rest.
      if (!req.complete) upstreamReq.destroy();
      record.end((upstreamRes.statusCode ?? 500) >= 400 ? 'failed' : 'completed');
    });
    upstreamRes.on('error', () => {
      res.destroy();
      record.end('interrupted', 'The upstream closed the connection mid-response.');
    });
  });

  req.on('data', (chunk: Buffer) => {
    record.request.push(chunk);
    if (upstreamReq.destroyed) return;
    if (!upstreamReq.write(chunk)) {
      req.pause();
      upstreamReq.once('drain', () => req.resume());
    }
  });
  req.on('end', () => {
    if (!upstreamReq.destroyed) upstreamReq.end();
    record.requestDone();
  });
  req.on('error', () => undefined);
  // Fires for every response; only an unfinished one means the client went away. Cancelling
  // upstream matters because an abandoned generation keeps billing.
  res.on('close', () => {
    if (res.writableFinished) return;
    clientGone = true;
    upstreamReq.destroy();
    record.end('interrupted', 'The client disconnected before the response finished.');
  });
}

type Head = Pick<IncomingMessage, 'statusCode' | 'headers'>;

type RecorderOptions = {
  storage: Storage;
  name: string;
  provider: string;
  captureMode: CaptureMode;
  autoTitle?: boolean;
  client?: string;
  clientKey?: string;
  /** An earlier recording to continue. */
  resume?: Session;
  /** Asked for every request, so a stricter choice applies to sessions that are already open. */
  keepsContent?: () => boolean;
};

/** Turns forwarded traffic into stored records. A failure in here must never reach forwarding. */
export class Recorder {
  readonly sessionId: string;
  private sequence = 0;
  private started = false;
  private titled: boolean;
  private gapReported = false;
  private readonly pending = new Set<Promise<void>>();
  private readonly active = new Set<() => void>();
  private readonly tracker = new ContentTracker();
  private analysis: NodeJS.Timeout | null = null;

  private title: string | null = null;
  /** Settles once the requests of a continued session are known to the rules. */
  private ready: Promise<void> = Promise.resolve();
  lastActive = Date.now();

  constructor(private readonly options: RecorderOptions) {
    this.titled = !options.autoTitle;
    if (options.resume) {
      const { id, title } = options.resume;
      this.sessionId = id;
      this.titled ||= Boolean(title);
      this.sequence = options.storage.listRequests(id).at(-1)?.sequence ?? 0;
      this.started = true;
      options.storage.reopenSession(id);
      this.ready = this.recall();
      this.track(this.ready);
      return;
    }
    this.sessionId = options.storage.createSession({
      name: options.name,
      source: 'capture',
      provider: options.provider,
      captureMode: options.captureMode,
      client: options.client,
      clientKey: options.clientKey,
    });
  }

  safely<T>(work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      if (!this.gapReported)
        console.error(
          `paalog: some traffic could not be recorded (${error instanceof Error ? error.message : error}). Forwarding continues.`,
        );
      this.gapReported = true;
      return undefined;
    }
  }

  /** `clock` gives the time of requests that are reported afterwards. */
  start(
    method: string,
    route: string,
    encoding: string | undefined,
    network: Network | null,
    clock?: () => number,
  ) {
    const { storage, captureMode } = this.options;
    const keep = captureMode === 'content' && (this.options.keepsContent?.() ?? true);
    this.lastActive = Date.now();
    const protocol = method === 'POST' ? detectProtocol(route) : 'unknown';
    const tick = clock ?? (() => performance.now());
    const moment = () => (clock ? new Date(clock()).toISOString() : now());
    const began = tick();
    const elapsed = () => Math.round(tick() - began);
    const request = new Observer();
    const response = new Observer();
    let head: Head | null = null;
    let headerMs: number | null = null;
    let firstByteMs: number | null = null;
    let done = false;
    let requestStored: Promise<{
      model: string | null;
      view: RequestView | null;
      warning: string | null;
    }> | null = null;

    if (!this.started) {
      this.started = true;
      this.safely(() => storage.updateSessionState(this.sessionId, 'streaming'));
    }
    const requestId = this.safely(() =>
      storage.createRequest({
        sessionId: this.sessionId,
        sequence: ++this.sequence,
        method,
        route,
        protocol,
        model: null,
        statusCode: null,
        lifecycle: 'streaming',
        startedAt: moment(),
        completedAt: null,
        timeToHeadersMs: null,
        firstContentMs: null,
        durationMs: null,
        requestBytes: 0,
        responseBytes: 0,
        captureComplete: true,
        captureWarning: null,
        network,
      }),
    );

    const storeRequest = () =>
      (requestStored ??= (async () => {
        const decoded = await decodeBody(request.body(), encoding, MAX_OBSERVATION_BYTES);
        const { warning } = decoded;
        // Redact before reading, so nothing derived from the body can carry a secret.
        const text = keep ? redactText(decoded.text) : decoded.text;
        const normalized = normalizeRequest(protocol, text);
        const problem = request.truncated
          ? 'Request body exceeded the observation limit.'
          : (warning ?? normalized.warning);
        const view = normalized.view;
        if (requestId)
          this.safely(() => {
            storage.updateRequestObservation(requestId, normalized.model, problem);
            if (keep && text)
              storage.addContent({
                requestId,
                direction: 'request',
                role: 'request',
                kind: 'json',
                text,
                bytes: request.bytes,
              });
            const title = keep && !this.titled ? latestPrompt(view) : null;
            // Agents also send small requests of their own, such as one that names the chat. Those
            // carry no tools, so a title from one gives way to the first request that has some.
            const settled = Boolean(view?.tools.length);
            if (title && (settled || !this.title)) {
              storage.setSessionTitle(this.sessionId, title, this.options.name, this.title);
              this.title = title;
              this.titled = settled;
            }
          });
        return { model: normalized.model, view, warning: problem };
      })());

    const record = {
      request,
      response,
      connected: (seen: Network) => {
        if (requestId) this.safely(() => storage.setNetwork(this.sessionId, requestId, seen));
      },
      headers: (upstreamRes: Head, timed = true) => {
        head = upstreamRes;
        if (timed) headerMs = elapsed();
      },
      firstByte: () => {
        firstByteMs ??= elapsed();
      },
      requestDone: () => this.track(storeRequest()),
      end: (lifecycle: Request['lifecycle'], problem: string | null = null) => {
        if (done) return;
        done = true;
        this.active.delete(stop);
        this.lastActive = Date.now();
        const durationMs = elapsed();
        const completedAt = moment();
        this.track(
          (async () => {
            const sent = await storeRequest();
            await this.ready;
            const type = String(head?.headers['content-type'] ?? '');
            const decoded = await decodeBody(
              response.body(),
              head?.headers['content-encoding'],
              MAX_OBSERVATION_BYTES,
            );
            const text = keep ? redactText(decoded.text) : decoded.text;
            const received = head ? normalizeResponse(protocol, type, text) : null;
            const unreadable =
              lifecycle === 'interrupted'
                ? null
                : response.truncated
                  ? 'Response body exceeded the observation limit.'
                  : (decoded.warning ?? (text ? received?.warning : null) ?? null);
            const warnings = [sent.warning, unreadable, problem].filter(Boolean);
            if (!requestId) return;
            this.safely(() => {
              storage.finishRequest(requestId, {
                // A request too long to keep in full cannot be read, but its answer names the model.
                model: sent.model ?? received?.model ?? null,
                statusCode: head?.statusCode ?? null,
                lifecycle,
                completedAt,
                timeToHeadersMs: headerMs,
                firstContentMs: firstByteMs,
                durationMs,
                requestBytes: request.bytes,
                responseBytes: response.bytes,
                captureComplete: !warnings.length,
                captureWarning: warnings.join(' ') || null,
                usage: received?.usage ?? null,
                summary: keep && received ? summarize(received.view) : null,
              });
              if (keep)
                storage.setSearchText(requestId, searchText(sent.view, received?.view ?? null));
              if (keep && text)
                storage.addContent({
                  requestId,
                  direction: 'response',
                  role: 'assistant',
                  kind: type.includes('event-stream') ? 'sse' : 'json',
                  text,
                  bytes: response.bytes,
                });
              const stored = keep ? storage.getRequest(requestId) : null;
              if (stored) this.tracker.observe(stored, sent.view, received?.view ?? null);
            });
            this.scheduleAnalysis();
          })(),
        );
      },
    };
    const stop = () => record.end('interrupted', 'PaaLog stopped before this request finished.');
    this.active.add(stop);
    return record;
  }

  /** Reads back what a continued session already holds, without holding up other traffic. */
  private async recall(): Promise<void> {
    const { storage } = this.options;
    for (const request of storage.listRequests(this.sessionId)) {
      await new Promise(setImmediate);
      const { request: sent, response } = viewsOf(
        request.protocol,
        storage.getRequest(request.id)?.content ?? [],
      );
      this.tracker.observe(request, sent, response);
    }
  }

  get busy(): boolean {
    return this.active.size + this.pending.size > 0;
  }

  private track(work: Promise<unknown>): void {
    const settled = work.then(
      () => undefined,
      (error: unknown) => {
        this.safely(() => {
          throw error;
        });
      },
    );
    this.pending.add(settled);
    void settled.finally(() => this.pending.delete(settled));
  }

  /** Batches bursts of parallel requests into one pass over the session. */
  private scheduleAnalysis(): void {
    this.analysis ??= setTimeout(() => this.analyze(), 400);
  }

  private analyze(): void {
    if (this.analysis) clearTimeout(this.analysis);
    this.analysis = null;
    const { storage } = this.options;
    this.safely(() => {
      storage.replaceToolCalls(this.sessionId, this.tracker.toolCalls());
      storage.replaceDiagnostics(this.sessionId, [
        ...diagnose(storage.listRequests(this.sessionId)),
        ...this.tracker.findings(this.sessionId),
      ]);
    });
  }

  async finish(): Promise<number> {
    // Closing the server does not wait for the handlers that end these.
    for (const stop of [...this.active]) stop();
    while (this.pending.size) await Promise.all(this.pending);
    const { storage } = this.options;
    if (!this.sequence) {
      this.safely(() => storage.deleteSession(this.sessionId));
      return 0;
    }
    this.analyze();
    this.safely(() => {
      const requests = storage.listRequests(this.sessionId);
      const last = requests.at(-1)?.lifecycle;
      const state = requests.every((request) => request.lifecycle === 'failed')
        ? 'failed'
        : last === 'interrupted'
          ? 'interrupted'
          : 'completed';
      // A session that went quiet ended with its last answer, not when PaaLog noticed.
      storage.updateSessionState(
        this.sessionId,
        state,
        (this.options.client && requests.at(-1)?.completedAt) || now(),
      );
    });
    return this.sequence;
  }
}

const UNRECORDED: ReturnType<Recorder['start']> = {
  request: new Observer(0),
  response: new Observer(0),
  connected: () => undefined,
  headers: () => undefined,
  firstByte: () => undefined,
  requestDone: () => undefined,
  end: () => undefined,
};

export type ServiceRoute = {
  id: string;
  label: string;
  upstream: string;
  /** The header that carries the client's own session ID. */
  sessionHeader: string;
  /** Where one request goes, for clients with more than one address. */
  resolve?: typeof codexTarget;
  /** The app that reports its sessions here instead of sending them through. */
  reports?: { id: string; label: string };
};

export type ServiceProxy = Server & {
  /** Sessions with recent traffic. */
  live(): number;
  /** Closes sessions that have been quiet for a while. */
  sweep(): void;
  finish(): Promise<void>;
};

const QUIET_MS = 5 * 60_000;
/** Where a client sends reports, after its own part of the path. */
export const TELEMETRY_PATH = '/telemetry';
const MAX_REPORT_BYTES = 64 * 1024 * 1024;

/** Forwards several clients at once and gives each of their sessions its own recording. */
export function createServiceProxy(options: {
  storage: Storage;
  port: number | NetServer;
  /** Looks up the client named by the first part of the path. */
  route: (id: string) => ServiceRoute | null;
  keep: () => Keep;
  quietMs?: number;
}): ServiceProxy {
  const { storage, quietMs = QUIET_MS } = options;
  const open = new Map<string, Recorder>();

  function recorderFor(
    client: { id: string; label: string; upstream: string },
    clientKey: string,
    create: boolean,
  ): Recorder | null {
    const keep = options.keep();
    const key = `${client.id}:${clientKey}`;
    const known = open.get(key);
    if (known || !create || keep === 'nothing') return known ?? null;
    const resume =
      (clientKey !== 'none' && storage.findClientSession(client.id, clientKey)) || null;
    const recorder = new Recorder({
      storage,
      name: client.label,
      provider: validateUpstream(client.upstream).host,
      captureMode: resume?.captureMode ?? keep,
      autoTitle: true,
      client: client.id,
      clientKey,
      resume: resume ?? undefined,
      keepsContent: () => options.keep() === 'content',
    });
    open.set(key, recorder);
    return recorder;
  }

  function forwarded(route: ServiceRoute, req: IncomingMessage, target: string, upstream: string) {
    if (options.keep() === 'nothing') return null;
    const header = req.headers[route.sessionHeader];
    const clientKey = typeof header === 'string' && header ? header.slice(0, 200) : 'none';
    const { pathname } = new URL(target, 'http://paalog.local');
    // Clients also check that the address is up, or list models. Only a question starts a recording.
    const question = req.method === 'POST' && detectProtocol(pathname) !== 'unknown';
    return recorderFor({ ...route, upstream }, clientKey, question);
  }

  const readers = new Map<string, TelemetryReader>();
  async function report(route: ServiceRoute, req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > MAX_REPORT_BYTES) return reply(res, 413, 'This report is too large');
      chunks.push(chunk);
    }
    // Answered first, since the client only needs to know that it arrived.
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    const { reports, upstream } = route;
    let reader = readers.get(route.id);
    if (!reader) {
      reader = new TelemetryReader((sessionId, create) =>
        recorderFor(
          { ...reports!, upstream },
          sessionId.slice(0, 200),
          create && options.keep() !== 'nothing',
        ),
      );
      readers.set(route.id, reader);
    }
    const { text } = await decodeBody(
      Buffer.concat(chunks),
      req.headers['content-encoding'],
      MAX_REPORT_BYTES,
    );
    reader.read(JSON.parse(text));
  }

  const server = createHttpServer((req, res) => {
    try {
      const [, id, rest] = /^\/+([^/?]+)(.*)$/s.exec(req.url ?? '') ?? [];
      const route = id ? options.route(id) : null;
      if (!route) return reply(res, 404, 'PaaLog does not know this client');
      if (refusedAtTheDoor(req, res)) return;
      if (route.reports && rest === TELEMETRY_PATH) {
        report(route, req, res).catch((error) => {
          console.error(`paalog: could not read a report (${String(error)})`);
          if (!res.headersSent) reply(res, 400, 'This report could not be read');
        });
        return;
      }
      const path = rest.startsWith('/') ? rest : `/${rest}`;
      const { upstream, target } = route.resolve?.(route.upstream, path, req.headers) ?? {
        upstream: route.upstream,
        target: path,
      };
      let recorder: Recorder | null = null;
      try {
        recorder = forwarded(route, req, target, upstream);
      } catch (error) {
        // Clients depend on this address, so a full disk must not stop them from working.
        console.error(
          `paalog: could not record a session (${String(error)}). Forwarding continues.`,
        );
      }
      forward(req, res, upstream, recorder, target);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else reply(res, 400, error instanceof Error ? error.message : 'Request failed');
    }
  });
  server.on('upgrade', refuseUpgrade);
  if (typeof options.port === 'number') server.listen(options.port, '127.0.0.1');
  else server.listen(options.port);

  const sweep = () => {
    for (const reader of readers.values())
      reader.sweep((recorder) => [...open.values()].includes(recorder));
    for (const [key, recorder] of open) {
      if (recorder.busy || Date.now() - recorder.lastActive < quietMs) continue;
      open.delete(key);
      // Nothing is pending, so this ends the session before another request can continue it.
      void recorder.finish();
    }
  };
  const timer = setInterval(sweep, 30_000);
  timer.unref();
  return Object.assign(server, {
    live: () => open.size,
    sweep,
    async finish() {
      clearInterval(timer);
      const recorders = [...open.values()];
      open.clear();
      await Promise.all(recorders.map((recorder) => recorder.finish()));
    },
  });
}
