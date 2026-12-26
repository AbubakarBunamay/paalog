import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Diagnostic,
  Annotation,
  Network,
  Request,
  Session,
  SessionUpdateSchema,
  PaaLogEvent,
  ToolCall,
} from '../shared/contracts.js';
import type { Exchange } from '../shared/exchange.js';
import { searchText } from '../shared/conversation.js';
import type { Severity, ToolStat } from '../shared/insights.js';
import { id, now } from '../shared/utils.js';
import { analyzeSession, viewsOf } from './analysis.js';

export type StoredContent = {
  id: string;
  requestId: string;
  direction: 'request' | 'response';
  role: string;
  kind: string;
  text: string;
  bytes: number;
};

/** One request's numbers. */
export type RequestFact = Pick<
  Request,
  | 'sessionId'
  | 'sequence'
  | 'model'
  | 'statusCode'
  | 'lifecycle'
  | 'startedAt'
  | 'firstContentMs'
  | 'durationMs'
  | 'requestBytes'
  | 'usage'
>;

const SCHEMA_VERSION = 5;
const RETAINED_EVENTS = 5000;
/** The most sessions one call can list or delete. */
export const MAX_LISTED = 10_000;

const SESSION_SELECT = `SELECT s.*, COUNT(r.id) request_count,
  COALESCE(s.model, (SELECT m.model FROM requests m WHERE m.session_id = s.id AND m.model IS NOT NULL
    GROUP BY m.model ORDER BY COUNT(*) DESC LIMIT 1)) main_model,
  SUM(CASE WHEN r.status_code >= 400 OR r.lifecycle = 'failed' THEN 1 ELSE 0 END) error_count,
  CAST(ROUND((julianday(MAX(COALESCE(r.completed_at, r.started_at))) - julianday(MIN(r.started_at)))
    * 86400000) AS INTEGER) wall_ms,
  SUM(CASE WHEN r.usage_input IS NOT NULL OR r.usage_output IS NOT NULL THEN 1 ELSE 0 END) usage_known,
  SUM(r.usage_input) tokens_input, SUM(r.usage_output) tokens_output
  FROM sessions s LEFT JOIN requests r ON r.session_id = s.id`;

/** Request columns that search reads. */
const REQUEST_FIELDS = ['model', 'summary', 'search_text'];
const likePattern = (query: string) => `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`;

/** Above this, rewriting the file holds up every connected client for seconds. */
const VACUUM_LIMIT = 200 * 1024 * 1024;
const OPEN_CAPTURES = `SELECT id, owner_pid AS pid, MAX(created_at, COALESCE(
    (SELECT MAX(started_at) FROM requests WHERE session_id = sessions.id), '')) AS last
  FROM sessions WHERE source = 'capture' AND state IN ('pending','streaming')`;
type OpenCapture = { id: string; pid: number | null; last: string };

/** After a restart of the computer, the process ID of an owner can belong to something else. */
const isOwned = ({ pid, last }: OpenCapture) =>
  Boolean(pid && isAlive(pid) && Date.parse(last) > Date.now() - uptime() * 1000 - 60_000);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class Storage {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  /** Set when no other PaaLog can be waiting for this database. */
  alone = false;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, 'paalog.sqlite');
    this.db = new DatabaseSync(file);
    // The data directory may already exist with looser permissions, so protect the file itself.
    if (process.platform !== 'win32') chmodSync(file, 0o600);
    // busy_timeout lets a dashboard and a capture process share one data directory.
    this.db.exec('PRAGMA busy_timeout = 3000');
    this.useWal();
    this.db.exec(
      'PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;',
    );
    if (this.schemaVersion() !== SCHEMA_VERSION) {
      // Another process may be updating the same directory, and a large one takes a while.
      this.db.exec('PRAGMA busy_timeout = 60000');
      this.transaction(() => this.migrate());
      this.db.exec('PRAGMA busy_timeout = 3000');
    }
    this.db
      .prepare('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?')
      .run(RETAINED_EVENTS);
  }

  /** SQLite does not wait for this one, so two processes that create a directory can collide. */
  private useWal(): void {
    for (let attempt = 0; ; attempt++)
      try {
        return this.db.exec('PRAGMA journal_mode = WAL');
      } catch (error) {
        if (attempt >= 60 || !/locked|busy/.test(String(error))) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
  }

  private schemaVersion(): number {
    return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  private migrate(): void {
    const version = this.schemaVersion();
    // Someone else finished while this process waited for its turn.
    if (version === SCHEMA_VERSION) return;
    if (version > SCHEMA_VERSION)
      throw new Error('This data directory was written by a newer version of PaaLog');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT, capture_mode TEXT NOT NULL, tags_json TEXT NOT NULL,
        outcome TEXT, created_at TEXT NOT NULL, ended_at TEXT, external_id TEXT
      );
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, method TEXT NOT NULL, route TEXT NOT NULL, protocol TEXT NOT NULL,
        model TEXT, status_code INTEGER, lifecycle TEXT NOT NULL, started_at TEXT NOT NULL,
        completed_at TEXT, time_to_headers_ms INTEGER, first_content_ms INTEGER, duration_ms INTEGER,
        request_bytes INTEGER NOT NULL DEFAULT 0, response_bytes INTEGER NOT NULL DEFAULT 0,
        capture_complete INTEGER NOT NULL DEFAULT 1, capture_warning TEXT,
        usage_input INTEGER, usage_output INTEGER,
        external_id TEXT,
        UNIQUE(session_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS content_blocks (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
        direction TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS diagnostics (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT REFERENCES requests(id) ON DELETE SET NULL, rule_id TEXT NOT NULL,
        severity TEXT NOT NULL, title TEXT NOT NULL, explanation TEXT NOT NULL,
        evidence_json TEXT NOT NULL, limitation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT REFERENCES requests(id) ON DELETE CASCADE, note TEXT NOT NULL,
        outcome TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tool_calls (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, call_key TEXT NOT NULL,
        position INTEGER NOT NULL, name TEXT NOT NULL, call_id TEXT, certainty TEXT NOT NULL,
        arguments_text TEXT, result_text TEXT, result_bytes INTEGER,
        is_error INTEGER NOT NULL DEFAULT 0, request_id TEXT, result_request_id TEXT,
        PRIMARY KEY (session_id, call_key)
      );
      CREATE INDEX IF NOT EXISTS sessions_created ON sessions(created_at);
      CREATE INDEX IF NOT EXISTS content_request ON content_blocks(request_id);
      CREATE INDEX IF NOT EXISTS diagnostics_session ON diagnostics(session_id);
      CREATE INDEX IF NOT EXISTS diagnostics_request ON diagnostics(request_id);
      CREATE INDEX IF NOT EXISTS annotations_session ON annotations(session_id);
      CREATE INDEX IF NOT EXISTS annotations_request ON annotations(request_id);
      CREATE INDEX IF NOT EXISTS events_session ON events(session_id);
    `);
    this.ensureColumn('sessions', 'external_id', 'TEXT');
    this.ensureColumn('sessions', 'title', 'TEXT');
    this.ensureColumn('sessions', 'owner_pid', 'INTEGER');
    this.ensureColumn('sessions', 'client', 'TEXT');
    this.ensureColumn('sessions', 'client_key', 'TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_client ON sessions(client, client_key)');
    this.ensureColumn('requests', 'external_id', 'TEXT');
    this.ensureColumn('requests', 'summary', 'TEXT');
    this.ensureColumn('requests', 'usage_cache_read', 'INTEGER');
    this.ensureColumn('requests', 'usage_cache_write', 'INTEGER');
    this.ensureColumn('requests', 'usage_cache_write_long', 'INTEGER');
    this.ensureColumn('requests', 'search_text', 'TEXT');
    this.ensureColumn('requests', 'network_json', 'TEXT');
    if (version < SCHEMA_VERSION) {
      const rows = this.db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>;
      for (const session of rows) this.indexText(session.id);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db
        .prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(SCHEMA_VERSION, now());
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column))
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /**
   * Closes captures whose process died without a clean shutdown. Sessions owned by a process
   * that is still running are left alone.
   */
  recoverAbandoned(): number {
    const open = this.db.prepare(OPEN_CAPTURES).all() as OpenCapture[];
    let recovered = 0;
    for (const session of open) {
      if (isOwned(session)) continue;
      this.db
        .prepare(
          `UPDATE requests SET lifecycle = 'interrupted', capture_complete = 0,
           capture_warning = 'PaaLog stopped before this request finished.'
           WHERE session_id = ? AND lifecycle IN ('pending','streaming')`,
        )
        .run(session.id);
      this.updateSessionState(session.id, 'interrupted', now());
      recovered += 1;
    }
    return recovered;
  }

  /** True while the process that owns a capture can still write to it. */
  isRecording(sessionId: string): boolean {
    const row = this.db.prepare(`${OPEN_CAPTURES} AND id = ?`).get(sessionId) as
      OpenCapture | undefined;
    return Boolean(row && isOwned(row));
  }

  /** Leaves a session alone once someone has named it. */
  setSessionTitle(
    sessionId: string,
    title: string,
    originalName: string,
    previous: string | null = null,
  ): void {
    this.db
      .prepare('UPDATE sessions SET title = ? WHERE id = ? AND title IS ? AND name = ?')
      .run(title, sessionId, previous, originalName);
    this.emit(sessionId, 'session.updated', {});
  }

  setSearchText(requestId: string, text: string): void {
    this.db.prepare('UPDATE requests SET search_text = ? WHERE id = ?').run(text, requestId);
  }

  /** Rebuilds search text from recorded bodies, for sessions that were not captured live. */
  indexText(sessionId: string): void {
    for (const { id: requestId, protocol } of this.listRequests(sessionId)) {
      const content = this.getRequest(requestId)?.content ?? [];
      if (!content.length) continue;
      const { request, response } = viewsOf(protocol, content);
      this.setSearchText(requestId, searchText(request, response));
    }
  }

  /** Accepts a full ID or enough of its start to be unique, with or without the prefix. */
  resolveId(kind: 'session' | 'request', given: string): string {
    const [table, prefix] = kind === 'session' ? ['sessions', 'ses_'] : ['requests', 'req_'];
    const wanted = given.startsWith(prefix) ? given : prefix + given;
    const found =
      wanted.length < prefix.length + 4
        ? []
        : (this.db
            .prepare(`SELECT id FROM ${table} WHERE substr(id, 1, ?) = ? LIMIT 2`)
            .all(wanted.length, wanted) as Array<{ id: string }>);
    if (found.length > 1)
      throw new Error(`More than one ${kind} starts with ${given}. Type more of it`);
    if (!found.length) throw new Error(`No ${kind} with the ID ${given}`);
    return found[0].id;
  }

  /** Sequence numbers of the requests that mention `query`. */
  searchRequests(sessionId: string, query: string): number[] {
    const like = likePattern(query);
    const rows = this.db
      .prepare(
        `SELECT sequence FROM requests WHERE session_id = ? AND
         (${REQUEST_FIELDS.map((field) => `${field} LIKE ? ESCAPE '\\'`).join(' OR ')}) ORDER BY sequence`,
      )
      .all(sessionId, ...REQUEST_FIELDS.map(() => like)) as Array<{ sequence: number }>;
    return rows.map((row) => row.sequence);
  }

  /** An earlier copy of an exported session: a previous import, or the original recording. */
  findImported(externalId: string): Session | null {
    const row = this.db
      .prepare('SELECT id FROM sessions WHERE external_id = ? OR id = ? LIMIT 1')
      .get(externalId, externalId) as { id: string } | undefined;
    return row ? this.getSession(row.id) : null;
  }

  replaceDiagnostics(sessionId: string, findings: Diagnostic[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM diagnostics WHERE session_id = ?').run(sessionId);
      for (const finding of findings) this.addDiagnostic(finding);
    });
    this.emit(sessionId, 'diagnostics.updated', { count: findings.length });
  }

  replaceToolCalls(sessionId: string, calls: ToolCall[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(sessionId);
      const insert = this.db.prepare(
        `INSERT INTO tool_calls (session_id,call_key,position,name,call_id,certainty,arguments_text,
         result_text,result_bytes,is_error,request_id,result_request_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      calls.forEach((call, position) =>
        insert.run(
          sessionId,
          call.id,
          position,
          call.name,
          call.callId,
          call.certainty,
          call.argumentsText,
          call.resultText,
          call.resultBytes,
          call.isError ? 1 : 0,
          call.requestId,
          call.resultRequestId,
        ),
      );
    });
  }

  listToolCalls(sessionId: string): ToolCall[] {
    return (
      this.db
        .prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY position')
        .all(sessionId) as Record<string, any>[]
    ).map((row) => ({
      id: row.call_key,
      name: row.name,
      callId: row.call_id,
      certainty: row.certainty,
      argumentsText: row.arguments_text,
      resultText: row.result_text,
      resultBytes: row.result_bytes,
      isError: Boolean(row.is_error),
      requestId: row.request_id,
      resultRequestId: row.result_request_id,
    }));
  }

  /** Saves everything `work` does in one step. Inside another transaction, it joins that one. */
  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createSession(input: {
    name: string;
    source: 'capture' | 'demo' | 'import';
    provider: string;
    model?: string | null;
    captureMode?: 'content' | 'metadata';
    tags?: string[];
    createdAt?: string;
    client?: string;
    /** The client's own ID for the session, so a resumed one continues its recording. */
    clientKey?: string;
  }): string {
    const sessionId = id('ses');
    this.db
      .prepare(
        `INSERT INTO sessions (id,name,source,state,provider,model,capture_mode,tags_json,created_at,owner_pid,client,client_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sessionId,
        input.name,
        input.source,
        'pending',
        input.provider,
        input.model ?? null,
        input.captureMode ?? 'content',
        JSON.stringify(input.tags ?? []),
        input.createdAt ?? now(),
        input.source === 'capture' ? process.pid : null,
        input.client ?? null,
        input.clientKey ?? null,
      );
    this.emit(sessionId, 'session.started', { sessionId });
    return sessionId;
  }

  /** The newest recording of a client's session. */
  findClientSession(client: string, clientKey: string): Session | null {
    const row = this.db
      .prepare(
        'SELECT id FROM sessions WHERE client = ? AND client_key = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(client, clientKey) as { id: string } | undefined;
    return row ? this.getSession(row.id) : null;
  }

  /** Continues a session that had ended, as when someone resumes a conversation. */
  reopenSession(sessionId: string): void {
    this.db
      .prepare(
        "UPDATE sessions SET state = 'streaming', ended_at = NULL, owner_pid = ? WHERE id = ?",
      )
      .run(process.pid, sessionId);
    this.emit(sessionId, 'session.updated', { state: 'streaming' });
  }

  updateSessionState(
    sessionId: string,
    state: Session['state'],
    endedAt: string | null = null,
  ): void {
    this.db
      .prepare('UPDATE sessions SET state = ?, ended_at = COALESCE(?, ended_at) WHERE id = ?')
      .run(state, endedAt, sessionId);
    this.emit(sessionId, 'session.updated', { state });
  }

  createRequest(input: Omit<Request, 'id' | 'usage'> & { usage?: Request['usage'] }): string {
    const requestId = id('req');
    this.db
      .prepare(
        `INSERT INTO requests
      (id,session_id,sequence,method,route,protocol,model,status_code,lifecycle,started_at,completed_at,time_to_headers_ms,first_content_ms,duration_ms,request_bytes,response_bytes,capture_complete,capture_warning,usage_input,usage_output,usage_cache_read,usage_cache_write,usage_cache_write_long,summary,network_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        requestId,
        input.sessionId,
        input.sequence,
        input.method,
        input.route,
        input.protocol,
        input.model,
        input.statusCode,
        input.lifecycle,
        input.startedAt,
        input.completedAt,
        input.timeToHeadersMs,
        input.firstContentMs,
        input.durationMs,
        input.requestBytes,
        input.responseBytes,
        input.captureComplete ? 1 : 0,
        input.captureWarning,
        input.usage?.input ?? null,
        input.usage?.output ?? null,
        input.usage?.cacheRead ?? null,
        input.usage?.cacheWrite ?? null,
        input.usage?.cacheWriteLong ?? null,
        input.summary ?? null,
        input.network ? JSON.stringify(input.network) : null,
      );
    this.emit(input.sessionId, 'request.started', { requestId, sequence: input.sequence });
    return requestId;
  }

  setNetwork(sessionId: string, requestId: string, network: Network): void {
    this.db
      .prepare('UPDATE requests SET network_json = ? WHERE id = ?')
      .run(JSON.stringify(network), requestId);
    this.emit(sessionId, 'request.updated', { requestId });
  }

  updateRequestObservation(
    requestId: string,
    model: string | null,
    captureWarning: string | null,
  ): void {
    this.db
      .prepare('UPDATE requests SET model = ?, capture_warning = ? WHERE id = ?')
      .run(model, captureWarning, requestId);
    const row = this.db.prepare('SELECT session_id FROM requests WHERE id = ?').get(requestId) as
      { session_id: string } | undefined;
    if (row) this.emit(row.session_id, 'request.updated', { requestId });
  }

  finishRequest(
    requestId: string,
    patch: Partial<
      Pick<
        Request,
        | 'model'
        | 'statusCode'
        | 'lifecycle'
        | 'completedAt'
        | 'timeToHeadersMs'
        | 'firstContentMs'
        | 'durationMs'
        | 'requestBytes'
        | 'responseBytes'
        | 'captureComplete'
        | 'captureWarning'
        | 'summary'
      >
    > & { usage?: Request['usage'] },
  ): void {
    const fields: string[] = [];
    const values: unknown[] = [];
    const mapping: Record<string, string> = {
      model: 'model',
      statusCode: 'status_code',
      lifecycle: 'lifecycle',
      completedAt: 'completed_at',
      timeToHeadersMs: 'time_to_headers_ms',
      firstContentMs: 'first_content_ms',
      durationMs: 'duration_ms',
      requestBytes: 'request_bytes',
      responseBytes: 'response_bytes',
      captureComplete: 'capture_complete',
      captureWarning: 'capture_warning',
      summary: 'summary',
    };
    for (const [key, column] of Object.entries(mapping)) {
      if (key in patch) {
        fields.push(`${column} = ?`);
        values.push(
          key === 'captureComplete'
            ? patch[key as keyof typeof patch]
              ? 1
              : 0
            : patch[key as keyof typeof patch],
        );
      }
    }
    if ('usage' in patch) {
      fields.push(
        'usage_input = ?',
        'usage_output = ?',
        'usage_cache_read = ?',
        'usage_cache_write = ?',
        'usage_cache_write_long = ?',
      );
      values.push(
        patch.usage?.input ?? null,
        patch.usage?.output ?? null,
        patch.usage?.cacheRead ?? null,
        patch.usage?.cacheWrite ?? null,
        patch.usage?.cacheWriteLong ?? null,
      );
    }
    if (!fields.length) return;
    values.push(requestId);
    this.db
      .prepare(`UPDATE requests SET ${fields.join(', ')} WHERE id = ?`)
      .run(...(values as Array<string | number | null>));
    const row = this.db.prepare('SELECT session_id FROM requests WHERE id = ?').get(requestId) as
      { session_id: string } | undefined;
    if (row)
      this.emit(row.session_id, 'request.updated', {
        requestId,
        lifecycle: patch.lifecycle,
        statusCode: patch.statusCode,
      });
  }

  addContent(input: Omit<StoredContent, 'id'>): void {
    this.db
      .prepare(
        'INSERT INTO content_blocks (id,request_id,direction,role,kind,text,bytes) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        id('blk'),
        input.requestId,
        input.direction,
        input.role,
        input.kind,
        input.text,
        input.bytes,
      );
  }

  addDiagnostic(input: Omit<Diagnostic, 'id'>): void {
    this.db
      .prepare(
        'INSERT INTO diagnostics (id,session_id,request_id,rule_id,severity,title,explanation,evidence_json,limitation) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(
        id('diag'),
        input.sessionId,
        input.requestId,
        input.ruleId,
        input.severity,
        input.title,
        input.explanation,
        JSON.stringify(input.evidence),
        input.limitation,
      );
  }

  emit(sessionId: string | null, kind: string, payload: Record<string, unknown>): number {
    const result = this.db
      .prepare('INSERT INTO events (session_id,kind,payload_json,created_at) VALUES (?,?,?,?)')
      .run(sessionId, kind, JSON.stringify(payload), now());
    return Number(result.lastInsertRowid);
  }

  listSessions(
    options: {
      q?: string;
      status?: string;
      /** Sessions that used this model. */
      model?: string;
      /** Sessions in which this rule found something. */
      rule?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Session[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit || 50), 1), MAX_LISTED);
    const offset = Math.max(Math.trunc(options.offset || 0), 0);
    const conditions = ['1=1'];
    const values: unknown[] = [];
    if (options.q?.trim()) {
      const fields = ['s.name', 's.title', 's.provider', 's.tags_json', 's.outcome'];
      conditions.push(
        `(${fields.map((field) => `${field} LIKE ? ESCAPE '\\'`).join(' OR ')} OR EXISTS
          (SELECT 1 FROM requests q WHERE q.session_id = s.id AND
            (${REQUEST_FIELDS.map((field) => `q.${field} LIKE ? ESCAPE '\\'`).join(' OR ')})))`,
      );
      const q = likePattern(options.q);
      values.push(...fields.map(() => q), ...REQUEST_FIELDS.map(() => q));
    }
    if (options.status) {
      conditions.push('s.state = ?');
      values.push(options.status);
    }
    if (options.model) {
      conditions.push(
        's.id IN (SELECT session_id FROM requests WHERE model = ? UNION SELECT id FROM sessions WHERE model = ?)',
      );
      values.push(options.model, options.model);
    }
    if (options.rule) {
      conditions.push('s.id IN (SELECT session_id FROM diagnostics WHERE rule_id = ?)');
      values.push(options.rule);
    }
    values.push(limit, offset);
    const rows = this.db
      .prepare(
        `${SESSION_SELECT} WHERE ${conditions.join(' AND ')}
      GROUP BY s.id ORDER BY s.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...(values as Array<string | number | null>)) as Record<string, unknown>[];
    return rows.map((row) => this.toSession(row));
  }

  /** Every request's numbers without its text, for totals across sessions. */
  requestFacts(from?: string): RequestFact[] {
    const rows = this.db
      .prepare(
        `SELECT session_id, sequence, model, status_code, lifecycle, started_at, first_content_ms,
         duration_ms, request_bytes, usage_input, usage_output, usage_cache_read, usage_cache_write,
         usage_cache_write_long FROM requests WHERE started_at >= ? ORDER BY session_id, sequence`,
      )
      .all(from ?? '') as Array<Record<string, any>>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      sequence: row.sequence,
      model: row.model,
      statusCode: row.status_code,
      lifecycle: row.lifecycle,
      startedAt: row.started_at,
      firstContentMs: row.first_content_ms,
      durationMs: row.duration_ms,
      requestBytes: row.request_bytes,
      usage:
        row.usage_input === null && row.usage_output === null
          ? null
          : {
              input: row.usage_input,
              output: row.usage_output,
              cacheRead: row.usage_cache_read,
              cacheWrite: row.usage_cache_write,
              cacheWriteLong: row.usage_cache_write_long,
            },
    }));
  }

  /** Models that requests named, most used first. */
  knownModels(): string[] {
    const rows = this.db
      .prepare(
        'SELECT model FROM requests WHERE model IS NOT NULL GROUP BY model ORDER BY COUNT(*) DESC, model',
      )
      .all() as Array<{ model: string }>;
    return rows.map((row) => row.model);
  }

  /** Tool calls made by requests that started at or after `from`. */
  toolTotals(from: string) {
    return this.db
      .prepare(
        `SELECT t.name, COUNT(*) calls, SUM(t.is_error) errors, SUM(COALESCE(t.result_bytes, 0)) resultBytes,
         COUNT(DISTINCT t.session_id) sessions
         FROM tool_calls t JOIN requests r ON r.id = COALESCE(t.request_id, t.result_request_id)
         WHERE r.started_at >= ? GROUP BY t.name ORDER BY calls DESC, t.name`,
      )
      .all(from) as Array<ToolStat & { sessions: number }>;
  }

  findingRows(): Array<{ sessionId: string; ruleId: string; severity: Severity; title: string }> {
    return this.db
      .prepare(
        `SELECT d.session_id sessionId, d.rule_id ruleId, d.severity, d.title FROM diagnostics d
         JOIN sessions s ON s.id = d.session_id ORDER BY s.created_at DESC, d.rowid`,
      )
      .all() as Array<{ sessionId: string; ruleId: string; severity: Severity; title: string }>;
  }

  getSession(sessionId: string): Session | null {
    const row = this.db.prepare(`${SESSION_SELECT} WHERE s.id=? GROUP BY s.id`).get(sessionId) as
      Record<string, unknown> | undefined;
    return row ? this.toSession(row) : null;
  }

  updateSession(sessionId: string, body: unknown): Session | null {
    const input = SessionUpdateSchema.parse(body);
    const parts: string[] = [];
    const values: unknown[] = [];
    if (input.name !== undefined) {
      parts.push('name=?', 'title=NULL');
      values.push(input.name);
    }
    if (input.tags !== undefined) {
      parts.push('tags_json=?');
      values.push(JSON.stringify(input.tags));
    }
    if (input.outcome !== undefined) {
      parts.push('outcome=?');
      values.push(input.outcome);
    }
    if (parts.length) {
      values.push(sessionId);
      this.db
        .prepare(`UPDATE sessions SET ${parts.join(',')} WHERE id=?`)
        .run(...(values as Array<string | number | null>));
      this.emit(sessionId, 'session.annotated', input as Record<string, unknown>);
    }
    return this.getSession(sessionId);
  }

  deleteSession(sessionId: string): boolean {
    const result = this.db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId);
    const deleted = Number(result.changes) > 0;
    if (deleted) {
      this.emit(null, 'session.deleted', { sessionId });
      this.compact();
    }
    return deleted;
  }

  /**
   * Clears deleted text out of the write-ahead log and gives the space back. Rewriting the file
   * locks out other writers, so it waits for a later delete while anything is recording, and a
   * large file is only rewritten when nobody can be waiting. Freed space is reused either way.
   */
  private compact(): void {
    const open = this.db.prepare(OPEN_CAPTURES).all() as OpenCapture[];
    try {
      const { size } = this.db
        .prepare(
          'SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()',
        )
        .get() as { size: number };
      if ((this.alone || size < VACUUM_LIMIT) && !open.some(isOwned)) this.db.exec('VACUUM');
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Another process is using the database. The rows are gone, and the space is reused.
    }
  }

  hasRequests(): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM requests LIMIT 1').get());
  }

  retentionCandidates(before: string, limit = 100): Session[] {
    const rows = this.db
      .prepare(
        `${SESSION_SELECT}
      WHERE COALESCE(s.ended_at, s.created_at) <= ? AND s.state IN ('completed','failed','interrupted')
      GROUP BY s.id ORDER BY s.created_at ASC LIMIT ?`,
      )
      .all(before, Math.min(Math.max(limit, 1), 1000)) as Record<string, unknown>[];
    return rows.map((row) => this.toSession(row));
  }

  pruneSessions(ids: string[]): number {
    if (!ids.length) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const placeholders = ids.map(() => '?').join(',');
      const result = this.db
        .prepare(
          `DELETE FROM sessions WHERE id IN (${placeholders}) AND state IN ('completed','failed','interrupted')`,
        )
        .run(...ids);
      this.db.exec('COMMIT');
      if (result.changes) {
        this.emit(null, 'session.deleted', { sessionIds: ids });
        this.compact();
      }
      return Number(result.changes);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  storageUsage(): {
    databaseBytes: number;
    walBytes: number;
    retainedContentBytes: number;
    totalBytes: number;
    softBudgetBytes: number;
    warning: boolean;
  } {
    const size = (path: string) => {
      try {
        return statSync(path).size;
      } catch {
        return 0;
      }
    };
    const databaseBytes = size(join(this.dataDir, 'paalog.sqlite'));
    const walBytes = size(join(this.dataDir, 'paalog.sqlite-wal'));
    const row = this.db
      .prepare('SELECT COALESCE(SUM(bytes), 0) retained_bytes FROM content_blocks')
      .get() as { retained_bytes: number };
    const totalBytes = databaseBytes + walBytes;
    const softBudgetBytes = 1024 * 1024 * 1024;
    return {
      databaseBytes,
      walBytes,
      retainedContentBytes: Number(row.retained_bytes ?? 0),
      totalBytes,
      softBudgetBytes,
      warning: totalBytes >= softBudgetBytes * 0.8,
    };
  }

  listRequests(sessionId: string): Request[] {
    const rows = this.db
      .prepare('SELECT * FROM requests WHERE session_id=? ORDER BY sequence ASC')
      .all(sessionId) as Record<string, unknown>[];
    return rows.map((row) => this.toRequest(row));
  }

  getRequest(requestId: string): (Request & { content: StoredContent[] }) | null {
    const row = this.db.prepare('SELECT * FROM requests WHERE id=?').get(requestId) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    const content = this.db
      .prepare(
        'SELECT id,request_id requestId,direction,role,kind,text,bytes FROM content_blocks WHERE request_id=? ORDER BY rowid',
      )
      .all(requestId) as StoredContent[];
    return { ...this.toRequest(row), content };
  }

  listContent(sessionId: string): Array<StoredContent & { requestId: string }> {
    return this.db
      .prepare(
        `SELECT c.id,c.request_id requestId,c.direction,c.role,c.kind,c.text,c.bytes
         FROM content_blocks c JOIN requests r ON r.id=c.request_id
         WHERE r.session_id=? ORDER BY r.sequence,c.rowid`,
      )
      .all(sessionId) as Array<StoredContent & { requestId: string }>;
  }

  importExchange(exchange: Exchange): string {
    const sessionId = id('ses');
    const requestIds = new Map<string, string>();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO sessions (id,name,source,state,provider,model,capture_mode,tags_json,outcome,created_at,ended_at,external_id,title)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          sessionId,
          exchange.session.name,
          'import',
          closed(exchange.session.state),
          exchange.session.provider,
          exchange.session.model,
          // A summary has no text, whatever the original recorded, so nothing may be read into that.
          exchange.content?.length ? exchange.session.captureMode : 'metadata',
          JSON.stringify([...new Set([...exchange.session.tags, 'imported'])]),
          exchange.session.outcome,
          exchange.session.createdAt,
          exchange.session.endedAt,
          exchange.session.id,
          exchange.session.title ?? null,
        );
      for (const request of exchange.requests) {
        const requestId = id('req');
        requestIds.set(request.id, requestId);
        this.db
          .prepare(
            `INSERT INTO requests
             (id,session_id,sequence,method,route,protocol,model,status_code,lifecycle,started_at,completed_at,time_to_headers_ms,first_content_ms,duration_ms,request_bytes,response_bytes,capture_complete,capture_warning,usage_input,usage_output,external_id,usage_cache_read,usage_cache_write,usage_cache_write_long,summary)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            requestId,
            sessionId,
            request.sequence,
            request.method,
            request.route,
            request.protocol,
            request.model,
            request.statusCode,
            closed(request.lifecycle),
            request.startedAt,
            request.completedAt,
            request.timeToHeadersMs,
            request.firstContentMs,
            request.durationMs,
            request.requestBytes,
            request.responseBytes,
            request.captureComplete ? 1 : 0,
            request.captureWarning,
            request.usage?.input ?? null,
            request.usage?.output ?? null,
            request.id,
            request.usage?.cacheRead ?? null,
            request.usage?.cacheWrite ?? null,
            request.usage?.cacheWriteLong ?? null,
            request.summary ?? null,
          );
      }
      for (const content of exchange.content ?? []) {
        const requestId = requestIds.get(content.requestId);
        if (!requestId) throw new Error(`Content references unknown request ${content.requestId}`);
        this.db
          .prepare(
            'INSERT INTO content_blocks (id,request_id,direction,role,kind,text,bytes) VALUES (?,?,?,?,?,?,?)',
          )
          .run(
            id('blk'),
            requestId,
            content.direction,
            content.role,
            content.kind,
            content.text,
            content.bytes,
          );
      }
      for (const diagnostic of exchange.diagnostics) {
        this.db
          .prepare(
            'INSERT INTO diagnostics (id,session_id,request_id,rule_id,severity,title,explanation,evidence_json,limitation) VALUES (?,?,?,?,?,?,?,?,?)',
          )
          .run(
            id('diag'),
            sessionId,
            diagnostic.requestId ? (requestIds.get(diagnostic.requestId) ?? null) : null,
            diagnostic.ruleId,
            diagnostic.severity,
            diagnostic.title,
            diagnostic.explanation,
            JSON.stringify(diagnostic.evidence),
            diagnostic.limitation,
          );
      }
      this.emit(sessionId, 'session.imported', { sessionId, externalId: exchange.session.id });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (exchange.content?.length) {
      const { toolCalls } = analyzeSession(
        this.listRequests(sessionId),
        this.listContent(sessionId),
      );
      this.replaceToolCalls(sessionId, toolCalls);
      this.indexText(sessionId);
    }
    return sessionId;
  }

  listDiagnostics(sessionId: string): Diagnostic[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM diagnostics WHERE session_id=?
         ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, rowid`,
      )
      .all(sessionId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      requestId: row.request_id ? String(row.request_id) : null,
      ruleId: String(row.rule_id),
      severity: row.severity as Diagnostic['severity'],
      title: String(row.title),
      explanation: String(row.explanation),
      evidence: JSON.parse(String(row.evidence_json)),
      limitation: String(row.limitation),
    }));
  }

  addAnnotation(input: {
    sessionId: string;
    requestId?: string | null;
    note: string;
    outcome?: string | null;
  }): Annotation {
    const annotation: Annotation = {
      id: id('ann'),
      sessionId: input.sessionId,
      requestId: input.requestId ?? null,
      note: input.note,
      outcome: input.outcome ?? null,
      createdAt: now(),
    };
    this.db
      .prepare(
        'INSERT INTO annotations (id,session_id,request_id,note,outcome,created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(
        annotation.id,
        annotation.sessionId,
        annotation.requestId,
        annotation.note,
        annotation.outcome,
        annotation.createdAt,
      );
    this.emit(input.sessionId, 'annotation.created', {
      annotationId: annotation.id,
      requestId: annotation.requestId,
    });
    return annotation;
  }

  updateAnnotation(sessionId: string, annotationId: string, note: string): boolean {
    const { changes } = this.db
      .prepare('UPDATE annotations SET note = ? WHERE id = ? AND session_id = ?')
      .run(note, annotationId, sessionId);
    if (changes) this.emit(sessionId, 'annotation.updated', { annotationId });
    return changes > 0;
  }

  deleteAnnotation(sessionId: string, annotationId: string): boolean {
    const { changes } = this.db
      .prepare('DELETE FROM annotations WHERE id = ? AND session_id = ?')
      .run(annotationId, sessionId);
    if (changes) this.emit(sessionId, 'annotation.deleted', { annotationId });
    return changes > 0;
  }

  listAnnotations(sessionId: string): Annotation[] {
    return this.db
      .prepare(
        'SELECT id,session_id sessionId,request_id requestId,note,outcome,created_at createdAt FROM annotations WHERE session_id=? ORDER BY rowid DESC',
      )
      .all(sessionId) as Annotation[];
  }

  events(afterId = 0): PaaLogEvent[] {
    return this.eventBatch(afterId).items;
  }

  eventBatch(afterId = 0): { items: PaaLogEvent[]; resyncRequired: boolean; latestId: number } {
    const oldest = this.db.prepare('SELECT MIN(id) id FROM events').get() as
      { id: number | null } | undefined;
    const latest = this.db.prepare('SELECT MAX(id) id FROM events').get() as
      { id: number | null } | undefined;
    const oldestId = Number(oldest?.id ?? 0);
    const latestId = Number(latest?.id ?? 0);
    const rows = this.db
      .prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 100')
      .all(afterId) as Record<string, unknown>[];
    return {
      items: rows.map((row) => ({
        id: Number(row.id),
        kind: String(row.kind),
        sessionId: row.session_id ? String(row.session_id) : null,
        payload: JSON.parse(String(row.payload_json)),
        createdAt: String(row.created_at),
      })),
      resyncRequired: afterId > 0 && oldestId > 0 && afterId < oldestId - 1,
      latestId,
    };
  }

  latestEventId(): number {
    const row = this.db.prepare('SELECT MAX(id) id FROM events').get() as { id: number | null };
    return Number(row.id ?? 0);
  }

  private toSession(row: Record<string, unknown>): Session {
    return {
      id: String(row.id),
      name: String(row.name),
      title: row.title ? String(row.title) : null,
      source: row.source as Session['source'],
      state: row.state as Session['state'],
      provider: String(row.provider),
      model: row.main_model ? String(row.main_model) : null,
      captureMode: row.capture_mode as Session['captureMode'],
      client: row.client ? String(row.client) : null,
      tags: JSON.parse(String(row.tags_json)),
      outcome: row.outcome ? String(row.outcome) : null,
      createdAt: String(row.created_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
      requestCount: Number(row.request_count ?? 0),
      errorCount: Number(row.error_count ?? 0),
      durationMs: row.wall_ms === null ? null : Math.max(Number(row.wall_ms), 0),
      usageCoverage: { known: Number(row.usage_known ?? 0), total: Number(row.request_count ?? 0) },
      tokens: Number(row.usage_known ?? 0)
        ? { input: Number(row.tokens_input ?? 0), output: Number(row.tokens_output ?? 0) }
        : null,
    };
  }

  private toRequest(row: Record<string, unknown>): Request {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      sequence: Number(row.sequence),
      method: String(row.method),
      route: String(row.route),
      protocol: String(row.protocol),
      model: row.model ? String(row.model) : null,
      statusCode: row.status_code === null ? null : Number(row.status_code),
      lifecycle: row.lifecycle as Request['lifecycle'],
      startedAt: String(row.started_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      timeToHeadersMs: row.time_to_headers_ms === null ? null : Number(row.time_to_headers_ms),
      firstContentMs: row.first_content_ms === null ? null : Number(row.first_content_ms),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      requestBytes: Number(row.request_bytes),
      responseBytes: Number(row.response_bytes),
      captureComplete: Boolean(row.capture_complete),
      captureWarning: row.capture_warning ? String(row.capture_warning) : null,
      usage:
        row.usage_input === null && row.usage_output === null
          ? null
          : {
              input: row.usage_input === null ? null : Number(row.usage_input),
              output: row.usage_output === null ? null : Number(row.usage_output),
              cacheRead: row.usage_cache_read as number | null,
              cacheWrite: row.usage_cache_write as number | null,
              cacheWriteLong: row.usage_cache_write_long as number | null,
            },
      summary: row.summary ? String(row.summary) : null,
      network: row.network_json ? (JSON.parse(String(row.network_json)) as Network) : null,
    };
  }
}

/** An imported record can never be in progress here. */
function closed(state: Session['state']): Session['state'] {
  return state === 'pending' || state === 'streaming' ? 'interrupted' : state;
}
