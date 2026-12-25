import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedDemo, seedHistory } from './demo.js';
import { Storage } from './storage.js';
import { parseExchange } from '../shared/exchange.js';

describe('SQLite storage', () => {
  it('persists and deletes a session with child requests transactionally', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-test-')));
    const id = storage.createSession({ name: 'Test', source: 'demo', provider: 'fixture' });
    storage.createRequest({
      sessionId: id,
      sequence: 1,
      method: 'POST',
      route: '/v1/test',
      protocol: 'fixture',
      model: null,
      statusCode: 200,
      lifecycle: 'completed',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      timeToHeadersMs: 1,
      firstContentMs: 2,
      durationMs: 3,
      requestBytes: 4,
      responseBytes: 5,
      captureComplete: true,
      captureWarning: null,
      usage: null,
    });
    expect(storage.getSession(id)?.requestCount).toBe(1);
    expect(storage.deleteSession(id)).toBe(true);
    expect(storage.getSession(id)).toBeNull();
    storage.db.close();
  });
  it('imports into new internal IDs and preserves external references/content', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-import-')));
    const exchange = parseExchange({
      schema: 'paalog.exchange/v1',
      generator: 'test',
      exportedAt: '2026-10-24T18:02:00.000Z',
      profile: 'content',
      session: {
        id: 'ses_external',
        name: 'Imported',
        source: 'demo',
        state: 'completed',
        provider: 'fixture',
        model: null,
        captureMode: 'content',
        tags: [],
        outcome: null,
        createdAt: '2026-10-24T18:00:00.000Z',
        endedAt: '2026-10-24T18:01:00.000Z',
        requestCount: 1,
        errorCount: 0,
        durationMs: 1000,
        usageCoverage: { known: 0, total: 1 },
      },
      requests: [
        {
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
          timeToHeadersMs: 1,
          firstContentMs: 2,
          durationMs: 3,
          requestBytes: 4,
          responseBytes: 5,
          captureComplete: true,
          captureWarning: null,
          usage: null,
        },
      ],
      diagnostics: [],
      content: [
        {
          requestId: 'req_external',
          direction: 'response',
          role: 'assistant',
          kind: 'text',
          text: 'imported content',
          bytes: 16,
        },
      ],
    });
    const importedId = storage.importExchange(exchange);
    expect(importedId).not.toBe(exchange.session.id);
    expect(storage.getSession(importedId)?.source).toBe('import');
    expect(storage.listRequests(importedId)).toHaveLength(1);
    expect(storage.listContent(importedId)[0].text).toBe('imported content');
    storage.db.close();
  });
  it('prunes only terminal sessions and cascades children', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-prune-')));
    const completed = storage.createSession({
      name: 'Old completed',
      source: 'demo',
      provider: 'fixture',
    });
    storage.updateSessionState(completed, 'completed', new Date().toISOString());
    const active = storage.createSession({
      name: 'Active',
      source: 'capture',
      provider: 'fixture',
    });
    const candidates = storage.retentionCandidates(new Date().toISOString());
    expect(candidates.map((candidate) => candidate.id)).toContain(completed);
    expect(candidates.map((candidate) => candidate.id)).not.toContain(active);
    expect(storage.pruneSessions([completed, active])).toBe(1);
    expect(storage.getSession(completed)).toBeNull();
    expect(storage.getSession(active)).not.toBeNull();
    storage.db.close();
  });
  it('stores and lists session annotations', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-annotation-')));
    const sessionId = storage.createSession({
      name: 'Annotated',
      source: 'demo',
      provider: 'fixture',
    });
    const annotation = storage.addAnnotation({
      sessionId,
      note: 'Reviewed the captured outcome',
      outcome: 'useful',
    });
    expect(annotation.sessionId).toBe(sessionId);
    expect(storage.listAnnotations(sessionId)).toHaveLength(1);
    storage.db.close();
  });
  it('signals when an event cursor is older than the retained event range', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-events-')));
    const sessionId = storage.createSession({
      name: 'Events',
      source: 'demo',
      provider: 'fixture',
    });
    storage.emit(sessionId, 'test.event', { ok: true });
    const latest = storage.eventBatch(0);
    expect(latest.items.length).toBeGreaterThan(0);
    expect(latest.resyncRequired).toBe(false);
    expect(latest.latestId).toBe(latest.items.at(-1)?.id);
    storage.db.exec('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events)');
    storage.emit(sessionId, 'test.event.2', { ok: true });
    expect(storage.eventBatch(1).resyncRequired).toBe(true);
    storage.db.close();
  });
  it('recovers captures left open by a dead process but not by a live one', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-recover-')));
    const open = (name: string) =>
      storage.createSession({ name, source: 'capture', provider: 'fixture' });
    const live = open('Live');
    const dead = open('Dead');
    // Linux and macOS cap process IDs far below this.
    storage.db.prepare('UPDATE sessions SET owner_pid = 2147483646 WHERE id = ?').run(dead);
    expect(storage.recoverAbandoned()).toBe(1);
    expect(storage.getSession(dead)?.state).toBe('interrupted');
    expect(storage.getSession(live)?.state).toBe('pending');
    storage.db.close();
  });
  it('does not mistake a process started since a reboot for the owner of a capture', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-reboot-')));
    const sessionId = storage.createSession({
      name: 'Before the power went',
      source: 'capture',
      provider: 'fixture',
      createdAt: new Date(Date.now() - uptime() * 1000 - 3_600_000).toISOString(),
    });
    expect(storage.isRecording(sessionId)).toBe(false);
    expect(storage.recoverAbandoned()).toBe(1);
    storage.db.close();
  });
  it('treats search wildcards as plain text', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-search-')));
    storage.createSession({ name: '100% done', source: 'demo', provider: 'fixture' });
    storage.createSession({ name: 'other', source: 'demo', provider: 'fixture' });
    expect(storage.listSessions({ q: '%' })).toHaveLength(1);
    expect(storage.listSessions({ q: '_' })).toHaveLength(0);
    storage.db.close();
  });
  it('opens a database written by the first release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paalog-migrate-'));
    const old = new DatabaseSync(join(dir, 'paalog.sqlite'));
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL,
      state TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, capture_mode TEXT NOT NULL,
      tags_json TEXT NOT NULL, outcome TEXT, created_at TEXT NOT NULL, ended_at TEXT);
      INSERT INTO sessions VALUES ('s','Old','capture','completed','p',NULL,'content','[]',NULL,'2026-01-01T00:00:00.000Z',NULL);`);
    old.close();
    const storage = new Storage(dir);
    expect(storage.getSession('s')).toMatchObject({ name: 'Old', title: null, tokens: null });
    storage.db.close();
  });
  it('removes deleted text from the files on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paalog-erase-'));
    const storage = new Storage(dir);
    const name = 'ERASE-ME-MARKER';
    const id = storage.createSession({ name, source: 'demo', provider: 'fixture' });
    storage.updateSession(id, { name: `${name}-2` });
    storage.deleteSession(id);
    storage.db.close();
    for (const file of readdirSync(dir))
      expect(readFileSync(join(dir, file)).includes(name)).toBe(false);
  });
  it('resolves the start of an ID and refuses unclear ones', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-ids-')));
    const make = () => storage.createSession({ name: 'x', source: 'demo', provider: 'fixture' });
    const full = make();
    expect(storage.resolveId('session', full.slice(0, 16))).toBe(full);
    expect(storage.resolveId('session', full.slice(4, 16))).toBe(full);
    for (const unknown of ['', 'ses_', full.slice(0, 6), 'ffffffffffff'])
      expect(() => storage.resolveId('session', unknown)).toThrow('No session');
    storage.db.exec('PRAGMA foreign_keys = OFF');
    storage.db.prepare('UPDATE sessions SET id = ? WHERE id = ?').run('ses_aaaa1', full);
    storage.db.prepare('UPDATE sessions SET id = ? WHERE id = ?').run('ses_aaaa2', make());
    expect(() => storage.resolveId('session', 'aaaa')).toThrow('More than one');
    storage.db.close();
  });
  it('makes recordings from an older version searchable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paalog-upgrade-'));
    const before = new Storage(dir);
    seedDemo(before);
    before.db.exec('UPDATE requests SET search_text = NULL; PRAGMA user_version = 2');
    expect(before.listSessions({ q: 'America/Vancouver' })).toHaveLength(0);
    before.db.close();
    const after = new Storage(dir);
    expect(after.listSessions({ q: 'America/Vancouver' }).length).toBeGreaterThan(0);
    after.db.close();
  });
  it('lists more than 500 sessions', () => {
    const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-many-')));
    storage.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 620)
      INSERT INTO sessions (id, name, source, state, provider, capture_mode, tags_json, created_at)
      SELECT 'ses_' || i, 'x', 'demo', 'completed', 'p', 'content', '[]', '2026-01-01' FROM n`);
    expect(storage.listSessions({ limit: 601 })).toHaveLength(601);
    storage.db.close();
  });
});

it('starts the demo over without leaving old samples behind', () => {
  const storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-demo-')));
  const seed = () => {
    seedDemo(storage);
    storage.transaction(() => seedHistory(storage));
    return storage.listSessions({ limit: 500 }).map(({ id }) => id);
  };
  const first = seed();
  const second = seed();
  expect(second).toHaveLength(first.length);
  expect(second.filter((id) => first.includes(id))).toEqual([]);
});
