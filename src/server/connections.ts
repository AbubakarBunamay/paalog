import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CLIENT_NAMES, type ClientState, type Keep, KeepSchema } from '../shared/contracts.js';
import { type ServiceRoute, TELEMETRY_PATH } from './proxy.js';
import { CHATGPT_API, codexTarget, OPENAI_API, validateUpstream } from './proxy-utils.js';

/** Fixed, because it is written into the settings of other programs. */
export const SERVICE_PORT = 4316;

const SavedSchema = z.object({
  keep: KeepSchema.default('content'),
  port: z.number().int().default(SERVICE_PORT),
  clients: z
    .record(
      z.string(),
      z.object({
        upstream: z.string(),
        previous: z.string().nullable().default(null),
        /** Kept because a PaaLog that starts at login does not see variables set in a shell. */
        folder: z.string().optional(),
      }),
    )
    .default({}),
});
type Saved = z.infer<typeof SavedSchema>;

/** Replaces a file in one step, so a crash cannot leave half of someone's settings behind. */
export function replaceFile(path: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  // Settings are often links into a dotfiles folder. Those stay links.
  const target = existsSync(path) ? realpathSync(path) : path;
  const kept = existsSync(target) ? statSync(target).mode & 0o777 : mode;
  const draft = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(draft, text, { mode: kept });
  chmodSync(draft, kept);
  renameSync(draft, target);
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

type Editor = {
  id: string;
  label: string;
  /** What a connection does not cover, given the settings and whether they are ours. */
  limit?: (text: string, connected: boolean) => string;
  reports?: ServiceRoute['reports'];
  resolve?: ServiceRoute['resolve'];
  upstream: string;
  /** Follows the service address. */
  path: string;
  sessionHeader: string;
  /** Where the settings are, by the client's own variable or its default. */
  variable: string;
  home: string;
  file: string;
  line: (address: string, text: string) => string;
  /** The address in the file now. Throws when the file cannot be understood. */
  current: (text: string) => string | null;
  /** The text with another address, or without one. `connect` says that the address is ours. */
  edit: (text: string, address: string | null, connect: boolean) => string;
  problem?: (text: string) => string | null;
  /** The address in use, when it depends on how the client is signed in. */
  signedIn?: (folder: string) => string | null;
};

type ClaudeSettings = { env?: Record<string, unknown> };
function claudeSettings(text: string): ClaudeSettings {
  const settings: unknown = text.trim() ? JSON.parse(text) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    throw new Error('It does not hold a settings object');
  const { env } = settings as ClaudeSettings;
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env)))
    throw new Error('Its env entry is not an object');
  return settings;
}

const ANTHROPIC_API = 'https://api.anthropic.com';
const isOn = (value: unknown) => /^(1|true|yes|on)$/i.test(String(value ?? ''));

/** Makes the desktop app report each request and answer to `address`, and nothing to anyone else. */
const telemetry = (address: string): Record<string, string> => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${address}${TELEMETRY_PATH}`,
  OTEL_LOG_RAW_API_BODIES: '1',
  // As much of a body as PaaLog keeps. The default cuts most conversations short.
  CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH: '2000000',
  OTEL_LOGS_EXPORT_INTERVAL: '1000',
});
const REPORTS_HERE = /^http:\/\/127\.0\.0\.1:\d+\/claude\/telemetry$/;
const reportsHere = (env: Record<string, unknown> = {}) =>
  REPORTS_HERE.test(String(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? ''));
/** Someone who already sends telemetry somewhere keeps it. */
const reportsElsewhere = (env: Record<string, unknown> = {}) =>
  !reportsHere(env) &&
  Object.keys(env).some((name) =>
    /^(CLAUDE_CODE_ENABLE_TELEMETRY$|(CLAUDE_CODE_)?OTEL_)/.test(name),
  );

/**
 * Claude Code prefers its settings over the shell, so connecting would silently replace what the
 * shell says. The way out is the same for all of it: put it in the settings.
 */
function onlyInShell(env: Record<string, unknown>): string | null {
  const shell = process.env;
  const cloud = ['BEDROCK', 'VERTEX', 'FOUNDRY']
    .map((name) => `CLAUDE_CODE_USE_${name}`)
    .find((name) => isOn(shell[name]) && env[name] === undefined);
  if (cloud) return `${cloud} is set in this shell. PaaLog cannot record cloud providers`;
  const address = shell.ANTHROPIC_BASE_URL?.replace(/\/$/, '');
  if (
    address &&
    !env.ANTHROPIC_BASE_URL &&
    address !== ANTHROPIC_API &&
    address !== shell.PAALOG_PROXY_URL &&
    !/^http:\/\/127\.0\.0\.1:\d+\/claude$/.test(address)
  )
    return 'ANTHROPIC_BASE_URL is set in this shell, and PaaLog would replace it. Move it into the env entry of your Claude settings, and PaaLog forwards to that address';
  // Turning telemetry on for PaaLog would also start the other exporters that the shell names.
  const exports =
    isOn(shell.CLAUDE_CODE_ENABLE_TELEMETRY) ||
    [shell.OTEL_METRICS_EXPORTER, shell.OTEL_TRACES_EXPORTER].some(
      (name) => name && name !== 'none',
    );
  if (exports && !reportsHere(shell) && !reportsElsewhere(env))
    return 'This shell sets up telemetry, and PaaLog would change what it sends. Move those variables into the env entry of your Claude settings, and PaaLog leaves them alone';
  return null;
}

const CODEX_KEY = /^\s*(?:openai_base_url|"openai_base_url"|'openai_base_url')\s*=\s*(.*?)\s*$/;

/** Splits a TOML file where its first table starts. Only lines before that are top-level keys. */
function topLevel(text: string): { lines: string[]; end: number } {
  const lines = text.split('\n');
  let quote: string | null = null;
  for (const [index, line] of lines.entries()) {
    if (!quote && /^\s*\[/.test(line)) return { lines, end: index };
    for (const [mark] of line.matchAll(/"""|'''/g))
      quote = quote === null ? mark : quote === mark ? null : quote;
  }
  return { lines, end: lines.length };
}

const tomlString = (value: string) =>
  /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/
    .exec(value)
    ?.slice(1)
    .find((part) => part !== undefined) ?? value;

const EDITORS: Editor[] = [
  {
    id: 'claude',
    label: CLIENT_NAMES.claude,
    limit: (text, connected) => {
      const { env } = claudeSettings(text);
      if (reportsElsewhere(env))
        return 'Sessions in the Claude desktop app are not recorded, because your Claude settings already send telemetry somewhere else';
      if (connected && !reportsHere(env))
        return 'Sessions in the Claude desktop app are not recorded yet. Disconnect and connect again to add them';
      return 'In the Claude desktop app, this covers Code sessions opened after connecting, and not ordinary chats';
    },
    reports: { id: 'claude-desktop', label: CLIENT_NAMES['claude-desktop'] },
    upstream: ANTHROPIC_API,
    path: '/claude',
    sessionHeader: 'x-claude-code-session-id',
    variable: 'CLAUDE_CONFIG_DIR',
    home: '.claude',
    file: 'settings.json',
    line: (address, text) => {
      const added = reportsElsewhere(claudeSettings(text).env) ? {} : telemetry(address);
      return `"env": ${JSON.stringify({ ANTHROPIC_BASE_URL: address, ...added }, null, 2)}`;
    },
    current: (text) => {
      const value = claudeSettings(text).env?.ANTHROPIC_BASE_URL;
      return typeof value === 'string' && value ? value : null;
    },
    edit: (text, address, connect) => {
      const settings = claudeSettings(text);
      const env = { ...settings.env };
      if (address) env.ANTHROPIC_BASE_URL = address;
      else delete env.ANTHROPIC_BASE_URL;
      if (connect && address && !reportsElsewhere(env)) Object.assign(env, telemetry(address));
      else if (reportsHere(env)) {
        const ours = telemetry('');
        delete env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
        for (const name in ours) if (env[name] === ours[name]) delete env[name];
      }
      const next = { ...settings, env };
      if (!Object.keys(env).length) delete (next as ClaudeSettings).env;
      // Written the way it was found, so disconnecting leaves little to see in a diff.
      const oneLine = !/^(\{\s*\})?$/.test(text.trim()) && !text.trim().includes('\n');
      const indent = oneLine ? undefined : (/^([ \t]+)"/m.exec(text)?.[1] ?? '  ');
      const end = text === '' || text.endsWith('\n') ? '\n' : '';
      return JSON.stringify(next, null, indent) + end;
    },
    problem: (text) => {
      const env = claudeSettings(text).env ?? {};
      const cloud = ['BEDROCK', 'VERTEX', 'FOUNDRY'].find((name) =>
        isOn(env[`CLAUDE_CODE_USE_${name}`]),
      );
      return cloud
        ? 'Claude Code uses a cloud provider here, which PaaLog cannot record'
        : onlyInShell(env);
    },
  },
  {
    id: 'codex',
    label: CLIENT_NAMES.codex,
    upstream: OPENAI_API,
    resolve: codexTarget,
    path: '/codex/v1',
    sessionHeader: 'session-id',
    variable: 'CODEX_HOME',
    home: '.codex',
    file: 'config.toml',
    line: (address) => `openai_base_url = "${address}"`,
    current: (text) => {
      const { lines, end } = topLevel(text);
      const value = lines.slice(0, end).map((line) => CODEX_KEY.exec(line)?.[1]);
      const found = value.find((item) => item !== undefined);
      return found === undefined ? null : tomlString(found);
    },
    edit: (text, address) => {
      const { lines, end } = topLevel(text);
      const at = lines.slice(0, end).findIndex((line) => CODEX_KEY.test(line));
      const line = address && `openai_base_url = ${JSON.stringify(address)}`;
      if (at >= 0) lines.splice(at, 1, ...(line ? [line] : []));
      // The first line is always top level, whatever follows.
      else if (line) lines.unshift(line);
      return lines.join('\n');
    },
    problem: (text) => {
      const { lines, end } = topLevel(text);
      const provider = lines
        .slice(0, end)
        .map((line) => /^\s*"?model_provider"?\s*=\s*(.*?)\s*$/.exec(line)?.[1])
        .find((item) => item !== undefined);
      if (provider !== undefined && tomlString(provider) !== 'openai')
        return `Codex uses its own provider here, ${tomlString(provider)}. Record it with paalog run instead`;
      return null;
    },
    signedIn: (folder) => {
      try {
        // Only which kind of login it is. The credentials in this file are never kept or shown.
        const auth = JSON.parse(read(join(folder, 'auth.json')) || '{}') as Record<string, unknown>;
        const chatgpt = auth.auth_mode
          ? /^chatgpt/i.test(String(auth.auth_mode))
          : Boolean(auth.tokens) && !auth.OPENAI_API_KEY;
        return chatgpt ? CHATGPT_API : null;
      } catch {
        return null; // Codex will say so itself
      }
    },
  },
];

const folderOf = ({ variable, home }: Editor) => process.env[variable] || join(homedir(), home);

export const CLIENT_IDS = EDITORS.map(({ id }) => id);

/** Points clients at PaaLog by their own settings files, and puts back what was there. */
export class Connections {
  constructor(private readonly dataDir: string) {}

  private get store(): string {
    return join(this.dataDir, 'connections.json');
  }

  private load(): Saved {
    try {
      return SavedSchema.parse(JSON.parse(read(this.store) || '{}'));
    } catch {
      return SavedSchema.parse({});
    }
  }

  private save(change: Partial<Saved>): void {
    replaceFile(this.store, `${JSON.stringify({ ...this.load(), ...change }, null, 2)}\n`);
  }

  get keep(): Keep {
    return this.load().keep;
  }
  set keep(keep: Keep) {
    this.save({ keep });
  }
  get port(): number {
    return this.load().port;
  }

  private editor(id: string): Editor {
    const editor = EDITORS.find((item) => item.id === id);
    if (!editor)
      throw new Error(`PaaLog cannot connect '${id}'. Choose one of: ${CLIENT_IDS.join(', ')}`);
    return editor;
  }

  private folder(editor: Editor): string {
    return process.env[editor.variable]
      ? folderOf(editor)
      : (this.load().clients[editor.id]?.folder ?? folderOf(editor));
  }

  private address(editor: Editor, port = this.port): string {
    return `http://127.0.0.1:${port}${editor.path}`;
  }

  private isOurs = (editor: Editor, address: string | null) =>
    Boolean(
      address &&
      /^http:\/\/127\.0\.0\.1:\d+/.test(address) &&
      address.replace(/\/$/, '').endsWith(editor.path),
    );

  private upstreamOf = (editor: Editor, current: string | null) =>
    current && !this.isOurs(editor, current) ? current : editor.upstream;

  private shown = (editor: Editor, upstream: string) =>
    (upstream === editor.upstream && editor.signedIn?.(this.folder(editor))) || upstream;

  state(id: string): ClientState {
    const editor = this.editor(id);
    const folder = this.folder(editor);
    const file = join(folder, editor.file);
    const address = this.address(editor);
    const state = {
      id,
      label: editor.label,
      connected: false,
      file,
      line: '',
      limit: null as string | null,
      upstream: this.shown(editor, this.load().clients[id]?.upstream ?? editor.upstream),
      problem: null as string | null,
    };
    if (!existsSync(folder))
      return { ...state, problem: `${editor.label} was not found on this computer` };
    try {
      const text = read(file);
      const current = editor.current(text);
      const connected = current === address;
      state.line = editor.line(address, text);
      state.limit = editor.limit?.(text, connected) ?? null;
      if (connected) return { ...state, connected };
      const upstream = this.upstreamOf(editor, current);
      validateUpstream(upstream);
      return {
        ...state,
        upstream: this.shown(editor, upstream),
        problem: editor.problem?.(text) ?? null,
      };
    } catch (error) {
      return {
        ...state,
        problem: `${file} could not be read. ${error instanceof Error ? error.message : error}`,
      };
    }
  }

  states(): ClientState[] {
    return CLIENT_IDS.map((id) => this.state(id));
  }

  connect(id: string): void {
    const editor = this.editor(id);
    const state = this.state(id);
    if (state.connected) return;
    if (state.problem) throw new Error(state.problem);
    const text = read(state.file);
    const current = editor.current(text);
    this.save({
      clients: {
        ...this.load().clients,
        [id]: {
          upstream: this.upstreamOf(editor, current),
          previous: this.isOurs(editor, current) ? null : current,
          folder: this.folder(editor),
        },
      },
    });
    replaceFile(state.file, editor.edit(text, this.address(editor), true));
  }

  /**
   * Changes the port and takes connected clients along. They are not checked again: what would stop
   * a new connection, such as a variable in this shell, is no reason to leave one behind.
   */
  move(port: number): void {
    const connected = EDITORS.filter(({ id }) => this.state(id).connected);
    this.save({ port });
    for (const editor of connected) {
      const file = join(this.folder(editor), editor.file);
      replaceFile(file, editor.edit(read(file), this.address(editor), true));
    }
  }

  /** Returns false when the client was not connected. */
  disconnect(id: string): boolean {
    const editor = this.editor(id);
    const file = join(this.folder(editor), editor.file);
    const text = read(file);
    if (!text) return false;
    let current: string | null;
    try {
      current = editor.current(text);
    } catch (error) {
      throw new Error(
        `${file} could not be read, so it was left alone. If it mentions ${this.address(editor)}, remove that entry`,
        { cause: error },
      );
    }
    // Someone may have changed the address since. Theirs stays.
    if (!this.isOurs(editor, current)) return false;
    // What was saved stays, because sessions that are still open keep sending here.
    replaceFile(file, editor.edit(text, this.load().clients[id]?.previous ?? null, false));
    return true;
  }

  route(id: string): ServiceRoute | null {
    const editor = EDITORS.find((item) => item.id === id);
    if (!editor) return null;
    const { label, sessionHeader, reports, resolve } = editor;
    const upstream = this.load().clients[id]?.upstream ?? editor.upstream;
    return { id, label, sessionHeader, reports, resolve, upstream };
  }
}

/** True when Claude's settings set an address, which it prefers over the one in its environment. */
export function claudeSettingsHaveAddress(): boolean {
  try {
    const [claude] = EDITORS;
    return claude.current(read(join(folderOf(claude), claude.file))) !== null;
  } catch {
    return false;
  }
}
