import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDashboardServer, type DashboardServer } from './dashboard.js';
import { seedDemo } from './demo.js';
import { Storage } from './storage.js';

let storage: Storage;
let server: DashboardServer;
let base: string;
let cookie: string;
let sessionIds: string[];

beforeEach(async () => {
  storage = new Storage(mkdtempSync(join(tmpdir(), 'paalog-dashboard-')));
  sessionIds = seedDemo(storage);
  server = createDashboardServer({ storage, port: 0 });
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const response = await fetch(`${base}/auth/bootstrap`, {
    method: 'POST',
    headers: { 'x-paalog-bootstrap-token': server.bootstrapToken },
  });
  cookie = response.headers.get('set-cookie')!.split(';')[0];
});
afterEach(() => {
  server.close();
  server.closeAllConnections();
  storage.db.close();
});

const call = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { cookie, ...init.headers } });
const get = async (path: string) => (await call(path)).json();

describe('access', () => {
  it('needs the cookie, which needs the right token', async () => {
    expect((await fetch(`${base}/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/events`)).status).toBe(401);
    const wrong = await fetch(`${base}/auth/bootstrap`, {
      method: 'POST',
      headers: { 'x-paalog-bootstrap-token': 'nope' },
    });
    expect(wrong.status).toBe(401);
    expect((await call('/sessions')).status).toBe(200);
  });
  it('accepts a launch token once', async () => {
    const token = server.launchToken();
    const exchange = () =>
      fetch(`${base}/auth/bootstrap`, {
        method: 'POST',
        headers: { 'x-paalog-bootstrap-token': token },
      }).then((response) => response.status);
    expect([await exchange(), await exchange()]).toEqual([200, 401]);
  });
  it('rejects mutations from other origins', async () => {
    const response = await call(`/sessions/${sessionIds[0]}`, {
      method: 'DELETE',
      headers: { origin: 'http://localhost:4173' },
    });
    expect(response.status).toBe(403);
    expect(storage.getSession(sessionIds[0])).not.toBeNull();
  });
});

describe('API', () => {
  it('reports the space recordings take, and warns above a limit', async () => {
    const before = await get('/storage');
    expect(before).toEqual({ usedBytes: expect.any(Number), warning: false });
    storage.warnAtBytes = before.usedBytes;
    expect((await get('/storage')).warning).toBe(true);
    // The file can stay as large after a deletion. Space that is free again must not count.
    storage.db.prepare('DELETE FROM sessions').run();
    const after = await get('/storage');
    expect(after.usedBytes).toBeLessThan(before.usedBytes);
    expect(after.warning).toBe(false);
  });
  it('answers bad input with 400 and missing records with 404', async () => {
    const patch = (body: string) =>
      call(`/sessions/${sessionIds[0]}`, { method: 'PATCH', body }).then((r) => r.status);
    expect(await patch('{')).toBe(400);
    expect(await patch('{"name":""}')).toBe(400);
    expect((await call('/sessions?limit=abc')).status).toBe(200);
    expect((await call('/sessions?status=nope')).status).toBe(400);
    expect((await call('/sessions/missing')).status).toBe(404);
  });

  it('separates new turns from history an earlier request already sent', async () => {
    const { items } = await get(`/sessions/${sessionIds[0]}/requests`);
    const first = await get(`/requests/${items[0].id}`);
    const second = await get(`/requests/${items[1].id}`);
    expect(first.continues).toBeNull();
    expect(second.continues).toMatchObject({ requestId: items[0].id, sequence: 1, turns: 2 });
    expect(second.view.request.turns.slice(2)[0].parts[0].kind).toBe('tool_result');
  });

  it('requires an acknowledgement to export content and keeps summaries free of it', async () => {
    const path = `/sessions/${sessionIds[0]}/export`;
    expect((await call(`${path}?profile=content`)).status).toBe(400);
    const summary = JSON.stringify(await get(path));
    expect(summary).not.toMatch(/invoice due date|toLocaleDateString/);
    const full = await get(`${path}?profile=content&acknowledge=true`);
    expect(JSON.stringify(full)).toContain('invoice due date');

    const { hash } = await (
      await call('/imports/preview', { method: 'POST', body: JSON.stringify(full) })
    ).json();
    const imported = await call('/imports', {
      method: 'POST',
      body: JSON.stringify({ exchange: full, previewHash: hash }),
    });
    expect(imported.status).toBe(201);
    const { sessionId } = await imported.json();
    expect((await get(`/sessions/${sessionId}/tools`)).items).toHaveLength(
      (await get(`/sessions/${sessionIds[0]}/tools`)).items.length,
    );
  });

  it('explains why an import was refused', async () => {
    const response = await call('/imports/preview', { method: 'POST', body: '{"schema":"x"}' });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/not a PaaLog export/);
  });

  it('refuses to delete a session that is still recording', async () => {
    const live = storage.createSession({ name: 'Live', source: 'capture', provider: 'x' });
    expect((await call(`/sessions/${live}`, { method: 'DELETE' })).status).toBe(409);
    storage.updateSessionState(live, 'completed');
    expect((await call(`/sessions/${live}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('streams changes made after connecting, not old history', async () => {
    const reader = (await call('/events')).body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toContain('event: ready');
    storage.updateSession(sessionIds[0], { name: 'Renamed' });
    const next = await read();
    expect(next).toContain('event: change');
    expect(next).toContain('session.annotated');
    expect(next).not.toContain('session.started');
    await reader.cancel();
  });
});

describe('editing', () => {
  const body = (value: unknown, method = 'POST') => ({ method, body: JSON.stringify(value) });
  it('edits and deletes notes', async () => {
    const path = `/sessions/${sessionIds[0]}/annotations`;
    const { id } = await (await call(path, body({ note: 'First' }))).json();
    expect((await call(`${path}/${id}`, body({ note: 'Second' }, 'PATCH'))).status).toBe(200);
    expect((await get(path)).items).toMatchObject([{ note: 'Second' }]);
    const elsewhere = `/sessions/${sessionIds[1]}/annotations/${id}`;
    expect((await call(elsewhere, { method: 'DELETE' })).status).toBe(404);
    expect((await call(`${path}/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await get(path)).items).toEqual([]);
  });
  it('explains invalid input and merges repeated tags', async () => {
    const path = `/sessions/${sessionIds[0]}`;
    const error = async (value: unknown) =>
      (await (await call(path, body(value, 'PATCH'))).json()).error;
    expect(await error({ name: '  ' })).toBe('Enter a name');
    expect(await error({ tags: ['t'.repeat(41)] })).toContain('at most 40 characters');
    const saved = await (await call(path, body({ tags: ['Bug', 'ui', 'bug'] }, 'PATCH'))).json();
    expect(saved.tags).toEqual(['Bug', 'ui']);
  });
  it('deletes several sessions, but never one that is recording', async () => {
    const live = storage.createSession({ name: 'x', source: 'capture', provider: 'fixture' });
    const all = { sessionIds: [...sessionIds.slice(0, 2), live] };
    expect((await call('/sessions/delete', body(all))).status).toBe(409);
    const some = { sessionIds: sessionIds.slice(0, 2) };
    expect(await (await call('/sessions/delete', body(some))).json()).toEqual({ deleted: 2 });
  });
  it('closes and deletes a session whose recorder crashed', async () => {
    const crashed = storage.createSession({ name: 'x', source: 'capture', provider: 'fixture' });
    storage.updateSessionState(crashed, 'streaming');
    storage.db.prepare('UPDATE sessions SET owner_pid = ? WHERE id = ?').run(2 ** 30, crashed);
    const { items } = await get('/sessions');
    expect(items.find((item: { id: string }) => item.id === crashed).state).toBe('interrupted');
    const removal = await call('/sessions/delete', body({ sessionIds: [crashed] }));
    expect(await removal.json()).toEqual({ deleted: 1 });
  });
  it('says when an import is already here', async () => {
    const exported = await get(`/sessions/${sessionIds[0]}/export`);
    const preview = await (await call('/imports/preview', body(exported))).json();
    expect(preview.existing.id).toBe(sessionIds[0]);
  });
  it('serves the overview, the story and a filtered list', async () => {
    const data = await get('/overview?range=7d');
    expect(data.totals.sessions).toBe(4);
    expect((await call('/overview?range=2d')).status).toBe(400);
    const story = await get(`/sessions/${sessionIds[0]}/story`);
    expect(story.answer.sequence).toBe(4);
    const list = await get('/sessions?sort=cost&limit=1');
    expect(list.items).toHaveLength(1);
    expect(list.total.sessions).toBe(4);
    expect((await call('/sessions?sort=nope')).status).toBe(400);
  });
  it('stops reporting a capture once it ends', async () => {
    server.endCapture();
    expect(await get('/status')).toMatchObject({ mode: 'history', capture: null });
  });
});
