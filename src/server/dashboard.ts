import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  AnnotationInputSchema,
  KeepSchema,
  NoteUpdateSchema,
  LifecycleSchema,
  SessionUpdateSchema,
  type Health,
  type Request,
  type ServiceState,
  type Status,
} from '../shared/contracts.js';
import { sharedTurns, type RequestView } from '../shared/conversation.js';
import { RANGES, SORTS, toolStats } from '../shared/insights.js';
import { MAX_EXCHANGE_BYTES } from '../shared/exchange.js';
import { viewsOf } from './analysis.js';
import { compareSessions } from './comparison.js';
import { contextBlocks, diffContext } from './context.js';
import { buildExport } from './exporter.js';
import { overview, sessionCards, sessionStory } from './insights.js';
import { assertPreviewHash, importError, previewExchange } from './imports.js';
import { estimateSessionCost, loadPrices, type PriceTable, requestCostParts } from './pricing.js';
import { PROVIDERS } from './providers.js';
import { isLoopbackHost } from './proxy-utils.js';
import { renderHtmlReport } from './report.js';
import { MAX_LISTED, type Storage } from './storage.js';
import { VERSION } from './version.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};
/** Captured text is untrusted: no inline script, no remote anything, no framing. */
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const EVENT_POLL_MS = 400;
const HEARTBEAT_MS = 20_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const notFound = (what: string) => new HttpError(404, `${what} not found`);

function json(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > limit) throw new HttpError(413, 'Request body is too large');
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

export type DashboardServer = Server & {
  bootstrapToken: string;
  launchToken(): string;
  /** Says that recording has stopped while the dashboard stays up. */
  endCapture(): void;
};

/** What the dashboard can change while PaaLog stays on. */
export type ServiceHandle = {
  state(): ServiceState;
  connect(id: string): void;
  disconnect(id: string): void;
  setKeep(keep: ServiceState['keep']): void;
};

export function createDashboardServer(options: {
  storage: Storage;
  /** A port, or a listener that already holds one. */
  port: number | NetServer;
  status?: Pick<Status, 'mode' | 'capture'>;
  service?: ServiceHandle;
  assetsDir?: string;
}): DashboardServer {
  const { storage } = options;
  const built = fileURLToPath(new URL('../../client', import.meta.url));
  const source = fileURLToPath(new URL('../../dist/client', import.meta.url));
  const assetsDir = resolve(options.assetsDir ?? (existsSync(built) ? built : source));
  const bootstrapToken = process.env.PAALOG_BOOTSTRAP_TOKEN ?? randomBytes(24).toString('hex');
  const auth = new Auth(bootstrapToken);
  const status: Status = {
    version: VERSION,
    mode: options.status?.mode ?? 'history',
    dataDir: storage.dataDir,
    capture: options.status?.capture ?? null,
    service: null,
  };

  const server = createServer(async (req, res) => {
    try {
      if (!isLoopbackHost(req.headers.host))
        throw new HttpError(400, 'Dashboard accepts loopback Host headers only');
      const { port } = server.address() as AddressInfo;
      if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req, port))
        throw new HttpError(403, 'Mutation origin is not allowed');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) return serveAsset(req, res, assetsDir, url.pathname);
      await handleApi(req, res, url, { storage, auth, status, port, service: options.service });
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error instanceof z.ZodError)
        return json(res, 400, { error: error.issues[0]?.message ?? 'Invalid input' });
      json(res, 500, { error: error instanceof Error ? error.message : 'Unknown server error' });
    }
  });
  if (typeof options.port === 'number') server.listen(options.port, '127.0.0.1');
  else server.listen(options.port);
  return Object.assign(server, {
    bootstrapToken,
    launchToken: () => auth.launchToken(),
    endCapture: () => void Object.assign(status, { mode: 'history', capture: null }),
  });
}

function sameOrigin(req: IncomingMessage, port: number): boolean {
  const { origin } = req.headers;
  // Non-browser clients send no Origin; they still need the session cookie.
  return !origin || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

/** Exchanges the token in the printed URL for an HttpOnly cookie. */
class Auth {
  private readonly sessions = new Map<string, number>();
  constructor(private readonly token: string) {}

  /** Cookies ignore ports, so each dashboard needs its own name. */
  private readonly launches = new Set<string>();

  private cookieName(port: number): string {
    return `paalog_${port}`;
  }

  /** A single-use token for links that pass through another program's arguments. */
  launchToken(): string {
    const token = randomBytes(24).toString('hex');
    this.launches.add(token);
    return token;
  }

  private matches(supplied: unknown): boolean {
    const given = Buffer.from(String(supplied ?? ''));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** For another PaaLog command that wants to open this dashboard. */
  launchFor(supplied: unknown): string {
    if (!this.matches(supplied)) throw new HttpError(401, 'Dashboard authentication required');
    return this.launchToken();
  }

  exchange(supplied: unknown, port: number): string {
    if (!this.launches.delete(String(supplied ?? '')) && !this.matches(supplied))
      throw new HttpError(401, 'This link is not valid for the running dashboard');
    const id = randomBytes(24).toString('hex');
    this.sessions.set(id, Date.now() + SESSION_LIFETIME_MS);
    return `${this.cookieName(port)}=${id}; Path=/; HttpOnly; SameSite=Strict`;
  }

  check(req: IncomingMessage, port: number): void {
    const prefix = `${this.cookieName(port)}=`;
    const id = (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix))
      ?.slice(prefix.length);
    const expiresAt = id ? this.sessions.get(id) : undefined;
    if (!id || !expiresAt || expiresAt <= Date.now())
      throw new HttpError(401, 'Dashboard authentication required');
    // Expiry slides, so a tab left open through a long run keeps working.
    this.sessions.set(id, Date.now() + SESSION_LIFETIME_MS);
  }
}

type Context = {
  storage: Storage;
  auth: Auth;
  status: Status;
  port: number;
  service?: ServiceHandle;
};

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  { storage, auth, status, port, service }: Context,
): Promise<void> {
  const route = `${req.method} ${url.pathname.replace(/^\/api\/v1/, '')}`;
  if (route === 'GET /health') {
    const health: Health = {
      ok: true,
      name: 'paalog',
      version: VERSION,
      node: process.version,
      storage: 'ready',
      pid: process.pid,
    };
    return json(res, 200, health);
  }
  if (route === 'POST /auth/bootstrap') {
    const cookie = auth.exchange(req.headers['x-paalog-bootstrap-token'], port);
    return json(res, 200, { ok: true }, { 'set-cookie': cookie });
  }
  if (route === 'POST /auth/launch')
    return json(res, 200, { token: auth.launchFor(req.headers['x-paalog-bootstrap-token']) });
  auth.check(req, port);

  const current = (): Status => ({ ...status, service: service?.state() ?? null });
  const [, clientId] = /^POST \/clients\/([\w-]+)$/.exec(route) ?? [];
  if (clientId || route === 'POST /service') {
    if (!service) throw new HttpError(409, 'Start PaaLog with: paalog start');
    const input = await readJson(req);
    try {
      if (!clientId) service.setKeep(z.object({ keep: KeepSchema }).parse(input).keep);
      else if (z.object({ connected: z.boolean() }).parse(input).connected)
        service.connect(clientId);
      else service.disconnect(clientId);
    } catch (error) {
      if (error instanceof z.ZodError) throw error;
      throw new HttpError(409, error instanceof Error ? error.message : 'That did not work');
    }
    return json(res, 200, current());
  }

  switch (route) {
    case 'GET /status':
      return json(res, 200, current());
    case 'GET /storage':
      return json(res, 200, storage.storageUsage());
    case 'GET /capabilities':
      return json(res, 200, { providers: PROVIDERS });
    case 'GET /events':
      return streamEvents(req, res, url, storage);
    case 'GET /overview': {
      storage.recoverAbandoned();
      const range = z.enum(RANGES).parse(url.searchParams.get('range') ?? '30d');
      return json(res, 200, overview(storage, loadPrices(storage.dataDir), range));
    }
    case 'GET /sessions': {
      const state = url.searchParams.get('status');
      // A recorder that crashed leaves its session open, and nothing else would close it.
      storage.recoverAbandoned();
      const { q, model, rule, since, until, sort, limit } = Object.fromEntries(url.searchParams);
      return json(
        res,
        200,
        sessionCards(storage, loadPrices(storage.dataDir), {
          q,
          model: model || undefined,
          rule: rule || undefined,
          since: since || undefined,
          until: until || undefined,
          status: state ? LifecycleSchema.parse(state) : undefined,
          sort: z.enum(SORTS).parse(sort || 'newest'),
          limit: Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), MAX_LISTED),
        }),
      );
    }
    case 'POST /imports/preview':
    case 'POST /imports': {
      const input = await readJson(req, MAX_EXCHANGE_BYTES + 1024);
      try {
        if (route === 'POST /imports/preview') {
          const { exchange, hash, summary, bytes } = previewExchange(input);
          const existing = storage.findImported(exchange.session.id);
          return json(res, 200, { hash, summary, bytes, existing });
        }
        const { exchange, previewHash } = input as { exchange?: unknown; previewHash?: string };
        if (!previewHash) throw new Error('Preview the file before importing it');
        const preview = previewExchange(exchange);
        assertPreviewHash(preview.exchange, previewHash);
        const sessionId = storage.importExchange(preview.exchange);
        return json(res, 201, { sessionId, summary: preview.summary });
      } catch (error) {
        throw new HttpError(400, importError(error));
      }
    }
    case 'POST /sessions/delete': {
      const { sessionIds } = z
        .object({ sessionIds: z.array(z.string()).min(1).max(MAX_LISTED) })
        .parse(await readJson(req));
      if (sessionIds.some((sessionId) => storage.isRecording(sessionId)))
        throw new HttpError(
          409,
          'One of these is still recording. Try again a few minutes after its last request.',
        );
      storage.recoverAbandoned();
      return json(res, 200, { deleted: storage.pruneSessions(sessionIds) });
    }
    case 'POST /comparisons': {
      const { sessionIds } = z
        .object({ sessionIds: z.tuple([z.string(), z.string()]) })
        .parse(await readJson(req));
      const prices = loadPrices(storage.dataDir);
      const [left, right] = sessionIds.map((sessionId) => {
        const session = storage.getSession(sessionId);
        if (!session) throw notFound('Session');
        return { session, requests: storage.listRequests(sessionId) };
      });
      const detail = (side: typeof left) => ({
        ...side,
        requests: priced(side.requests, prices),
        cost: estimateSessionCost(side.requests, prices),
        tools: toolStats(storage.listToolCalls(side.session.id)),
        findings: storage.listDiagnostics(side.session.id),
        story: sessionStory(storage, side.requests),
      });
      return json(res, 200, {
        ...compareSessions(left, right),
        left: detail(left),
        right: detail(right),
      });
    }
    case 'POST /diffs': {
      const { requestIds } = z
        .object({ requestIds: z.tuple([z.string(), z.string()]) })
        .parse(await readJson(req));
      const [left, right] = requestIds.map((requestId) => {
        const request = storage.getRequest(requestId);
        if (!request) throw notFound('Request');
        return contextBlocks(request.protocol, request.content);
      });
      return json(res, 200, diffContext(left, right));
    }
  }

  const requestMatch = /^GET \/requests\/([^/]+)$/.exec(route);
  if (requestMatch) return json(res, 200, requestDetail(storage, requestMatch[1]));

  const noteMatch = /^(PATCH|DELETE) \/sessions\/([^/]+)\/annotations\/([^/]+)$/.exec(route);
  if (noteMatch) {
    const [, method, owner, noteId] = noteMatch;
    const found =
      method === 'DELETE'
        ? storage.deleteAnnotation(owner, noteId)
        : storage.updateAnnotation(owner, noteId, NoteUpdateSchema.parse(await readJson(req)).note);
    if (!found) throw notFound('Note');
    return json(res, 200, { ok: true });
  }

  const match = /^([A-Z]+) \/sessions\/([^/]+)(?:\/([a-z-]+))?$/.exec(route);
  if (!match) throw notFound('Endpoint');
  const [, method, sessionId, child = ''] = match;
  const session = storage.getSession(sessionId);
  if (!session) throw notFound('Session');

  switch (`${method} ${child}`) {
    case 'GET ':
      return json(res, 200, session);
    case 'PATCH ':
      return json(
        res,
        200,
        storage.updateSession(sessionId, SessionUpdateSchema.parse(await readJson(req))),
      );
    case 'DELETE ':
      if (storage.isRecording(sessionId))
        throw new HttpError(
          409,
          'This session is still recording. Try again a few minutes after its last request.',
        );
      storage.deleteSession(sessionId);
      return json(res, 200, { ok: true });
    case 'GET requests': {
      const prices = loadPrices(storage.dataDir);
      return json(res, 200, {
        items: priced(storage.listRequests(sessionId), prices),
      });
    }
    case 'GET matches': {
      const query = url.searchParams.get('q')?.trim();
      return json(res, 200, { items: query ? storage.searchRequests(sessionId, query) : [] });
    }
    case 'GET diagnostics':
      return json(res, 200, { items: storage.listDiagnostics(sessionId) });
    case 'GET tools':
      return json(res, 200, { items: storage.listToolCalls(sessionId) });
    case 'GET story':
      return json(res, 200, sessionStory(storage, storage.listRequests(sessionId)));
    case 'GET cost':
      return json(
        res,
        200,
        estimateSessionCost(storage.listRequests(sessionId), loadPrices(storage.dataDir)),
      );
    case 'GET annotations':
      return json(res, 200, { items: storage.listAnnotations(sessionId) });
    case 'POST annotations': {
      const input = AnnotationInputSchema.parse(await readJson(req));
      if (input.requestId) {
        const request = storage.getRequest(input.requestId);
        if (!request) throw notFound('Request');
        if (request.sessionId !== sessionId)
          throw new HttpError(400, 'Request does not belong to this session');
      }
      return json(res, 201, storage.addAnnotation({ sessionId, ...input }));
    }
    case 'GET export': {
      const profile = url.searchParams.get('profile') === 'content' ? 'content' : 'summary';
      if (profile === 'content' && url.searchParams.get('acknowledge') !== 'true')
        throw new HttpError(400, 'Exporting content needs an explicit acknowledgement');
      let exported: NonNullable<ReturnType<typeof buildExport>>;
      try {
        exported = buildExport(storage, sessionId, profile)!;
      } catch (error) {
        throw new HttpError(413, error instanceof Error ? error.message : String(error));
      }
      if (url.searchParams.get('format') !== 'html') return json(res, 200, exported);
      const page = renderHtmlReport(exported, loadPrices(storage.dataDir));
      res.writeHead(200, {
        'content-type': MIME['.html'],
        'content-disposition': 'attachment; filename="paalog-report.html"',
        'cache-control': 'no-store',
        ...SECURITY_HEADERS,
      });
      return void res.end(page);
    }
  }
  throw notFound('Endpoint');
}

const priced = (requests: Request[], prices: PriceTable) =>
  requests.map((request) => {
    const cost = requestCostParts(request.model, request.usage, prices);
    const costMicros = cost && cost.fresh + cost.cacheRead + cost.cacheWrite + cost.output;
    return { ...request, cost, costMicros };
  });

/** How far back to look for the request this one continues. */
const LOOKBACK = 6;

/**
 * A request with its parsed bodies, plus how much of its history an earlier request already
 * carried. Clients resend whole conversations, and this is what lets the UI show only the new part.
 */
function requestDetail(storage: Storage, requestId: string) {
  const detail = storage.getRequest(requestId);
  if (!detail) throw notFound('Request');
  const { content, ...request } = detail;
  const views = viewsOf(request.protocol, content);
  return {
    request,
    content,
    view: views,
    continues: views.request ? findPrevious(storage, request, views.request) : null,
  };
}

function findPrevious(storage: Storage, request: Request, view: RequestView) {
  let best: { requestId: string; sequence: number; turns: number } | null = null;
  const earlier = storage
    .listRequests(request.sessionId)
    .filter((item) => item.sequence < request.sequence && item.protocol === request.protocol)
    .slice(-LOOKBACK)
    .reverse();
  for (const item of earlier) {
    const before = viewsOf(item.protocol, storage.getRequest(item.id)?.content ?? []).request;
    if (!before?.turns.length) continue;
    let turns = sharedTurns(before.turns, view.turns);
    const whole = turns === before.turns.length;
    // The turn after a fully shared history is that request's own response coming back.
    if (whole && view.turns[turns]?.role === 'assistant') turns += 1;
    if (turns > (best?.turns ?? 0)) best = { requestId: item.id, sequence: item.sequence, turns };
    if (whole) break;
  }
  return best;
}

function streamEvents(req: IncomingMessage, res: ServerResponse, url: URL, storage: Storage): void {
  const last = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0);
  // Without a cursor, start from now: the page has just loaded current state.
  let cursor = Number.isFinite(last) && last > 0 ? last : storage.latestEventId();
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...SECURITY_HEADERS,
  });
  res.write(`retry: 1000\nid: ${cursor}\nevent: ready\ndata: {}\n\n`);
  let quietSince = Date.now();
  const poll = () => {
    try {
      const batch = storage.eventBatch(cursor);
      if (batch.resyncRequired) {
        cursor = batch.latestId;
        res.write(`id: ${cursor}\nevent: resync\ndata: {}\n\n`);
      } else
        for (const event of batch.items) {
          cursor = event.id;
          const data = { kind: event.kind, sessionId: event.sessionId, ...event.payload };
          res.write(`id: ${event.id}\nevent: change\ndata: ${JSON.stringify(data)}\n\n`);
        }
      if (batch.items.length) quietSince = Date.now();
      else if (Date.now() - quietSince > HEARTBEAT_MS) {
        quietSince = Date.now();
        storage.recoverAbandoned();
        res.write(': still here\n\n');
      }
    } catch {
      // A locked or closing database ends this stream; the browser reconnects from its cursor.
      clearInterval(timer);
      res.end();
    }
  };
  const timer = setInterval(poll, EVENT_POLL_MS);
  res.on('close', () => clearInterval(timer));
}

function serveAsset(
  req: IncomingMessage,
  res: ServerResponse,
  assetsDir: string,
  pathname: string,
): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw notFound('Page');
  const requested = pathname === '/' ? '/index.html' : pathname;
  const file = resolve(join(assetsDir, normalize(requested)));
  if (!file.startsWith(`${assetsDir}${sep}`) || !existsSync(file) || !statSync(file).isFile()) {
    if (requested === '/index.html')
      throw new HttpError(404, 'Dashboard assets not built. Run npm run build.');
    throw notFound('Page');
  }
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'content-security-policy': CSP,
    // Vite puts a content hash in every asset name, so only the HTML can go stale.
    'cache-control': requested.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file).pipe(res);
}
