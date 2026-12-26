import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connections } from './connections.js';
import { CHATGPT_API, OPENAI_API } from './proxy-utils.js';
import { launchAgent, loginCommand, systemdArgument, systemdUnit } from './login-item.js';

let home: string;
let connections: Connections;
const claude = () => join(home, 'claude/settings.json');
const codex = () => join(home, 'codex/config.toml');
const text = (path: string) => readFileSync(path, 'utf8');
const CLAUDE = 'http://127.0.0.1:4316/claude';
const CODEX = 'http://127.0.0.1:4316/codex/v1';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'paalog-home-'));
  for (const folder of ['claude', 'codex', 'data']) mkdirSync(join(home, folder));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
  vi.stubEnv('CODEX_HOME', join(home, 'codex'));
  for (const name of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_ENABLE_TELEMETRY'])
    vi.stubEnv(name, undefined);
  connections = new Connections(join(home, 'data'));
});
afterEach(() => void vi.unstubAllEnvs());

describe('Claude Code settings', () => {
  it('adds its entries, keeps the rest, and restores the file exactly', () => {
    const before = '{\n    "model": "opus",\n    "env": {\n        "FOO": "1"\n    }\n}\n';
    writeFileSync(claude(), before, { mode: 0o640 });
    connections.connect('claude');
    const { model, env } = JSON.parse(text(claude()));
    expect(model).toBe('opus');
    expect(env).toMatchObject({
      FOO: '1',
      ANTHROPIC_BASE_URL: CLAUDE,
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${CLAUDE}/telemetry`,
      OTEL_LOG_RAW_API_BODIES: '1',
    });
    // What the dialog shows is what the file gets.
    const shown = JSON.parse(`{${connections.state('claude').line}}`).env;
    expect({ FOO: '1', ...shown }).toEqual(env);
    // Windows has no such permissions, and reports the same ones for every file.
    if (process.platform !== 'win32') expect(statSync(claude()).mode & 0o777).toBe(0o640);
    expect(connections.state('claude').connected).toBe(true);
    expect(connections.disconnect('claude')).toBe(true);
    expect(text(claude())).toBe(before);
    expect(connections.disconnect('claude')).toBe(false);
  });
  it('keeps a file on one line that was on one line', () => {
    const before = '{"env":{"FOO":"1"},"theme":"dark"}';
    writeFileSync(claude(), before);
    connections.connect('claude');
    connections.disconnect('claude');
    expect(text(claude())).toBe(before);
  });
  it('stays readable when the entries of PaaLog are all there is', () => {
    writeFileSync(claude(), '{}\n');
    connections.connect('claude');
    expect(text(claude()).split('\n').length).toBeGreaterThan(5);
    connections.disconnect('claude');
    expect(text(claude())).toBe('{}\n');
  });
  it('leaves telemetry alone that goes somewhere else', () => {
    const before = '{"env":{"CLAUDE_CODE_ENABLE_TELEMETRY":"1","OTEL_LOGS_EXPORTER":"console"}}';
    writeFileSync(claude(), before);
    connections.connect('claude');
    expect(Object.keys(JSON.parse(text(claude())).env)).toHaveLength(3);
    expect(connections.state('claude').limit).toContain('somewhere else');
    connections.disconnect('claude');
    expect(text(claude())).toBe(before);
  });
  it('says when a connection made earlier does not cover the desktop app', () => {
    writeFileSync(claude(), `{"env":{"ANTHROPIC_BASE_URL":"${CLAUDE}"}}`);
    expect(connections.state('claude')).toMatchObject({ connected: true });
    expect(connections.state('claude').limit).toContain('connect again');
    connections.disconnect('claude');
    connections.connect('claude');
    expect(connections.state('claude').limit).toContain('covers Code sessions');
    expect(connections.state('codex').limit).toBeNull();
  });
  it('works without a file and leaves no empty env behind', () => {
    connections.connect('claude');
    connections.disconnect('claude');
    expect(JSON.parse(text(claude()))).toEqual({});
  });
  it('forwards to the gateway that was set before, and puts it back', () => {
    writeFileSync(claude(), '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example/v2"}}');
    connections.connect('claude');
    expect(connections.route('claude')!.upstream).toBe('https://gateway.example/v2');
    connections.connect('claude');
    connections.disconnect('claude');
    expect(JSON.parse(text(claude())).env.ANTHROPIC_BASE_URL).toBe('https://gateway.example/v2');
  });
  it('leaves an address alone that someone set after connecting', () => {
    connections.connect('claude');
    const theirs = '{"env":{"ANTHROPIC_BASE_URL":"https://other.example"}}';
    writeFileSync(claude(), theirs);
    expect(connections.disconnect('claude')).toBe(false);
    expect(text(claude())).toBe(theirs);
  });
  it('refuses broken files and cloud providers without touching them', () => {
    for (const broken of [
      '{ "env": ',
      '[]',
      '{"env":3}',
      '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}',
    ]) {
      writeFileSync(claude(), broken);
      expect(() => connections.connect('claude')).toThrow();
      expect(text(claude())).toBe(broken);
    }
  });
  it('moves to another port and back, whatever the shell says by then', () => {
    connections.connect('claude');
    connections.connect('codex');
    const before = [text(claude()), text(codex())];
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.example.com');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    connections.move(5000);
    expect(connections.port).toBe(5000);
    expect(connections.states().map(({ connected }) => connected)).toEqual([true, true]);
    expect(text(claude())).toContain('http://127.0.0.1:5000/claude/telemetry');
    expect(text(claude())).not.toContain('4316');
    expect(text(codex())).toContain('http://127.0.0.1:5000/codex/v1');
    connections.move(4316);
    expect([text(claude()), text(codex())]).toEqual(before);
  });
  it('does not start exporters that the shell names', () => {
    vi.stubEnv('OTEL_METRICS_EXPORTER', 'none');
    expect(connections.state('claude').problem).toBeNull();
    vi.stubEnv('OTEL_METRICS_EXPORTER', 'otlp');
    expect(connections.state('claude').problem).toContain('telemetry');
  });
  it('does not replace what only the shell says', () => {
    const problem = () => connections.state('claude').problem;
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.example.com');
    expect(problem()).toContain('ANTHROPIC_BASE_URL is set in this shell');
    expect(() => connections.connect('claude')).toThrow();
    expect(existsSync(claude())).toBe(false);
    writeFileSync(claude(), '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example.com"}}');
    expect(problem()).toBeNull();
    writeFileSync(claude(), '{}');
    for (const own of ['https://api.anthropic.com/', CLAUDE]) {
      vi.stubEnv('ANTHROPIC_BASE_URL', own);
      expect(problem()).toBeNull();
    }
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    expect(problem()).toContain('CLAUDE_CODE_USE_BEDROCK');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', undefined);
    vi.stubEnv('CLAUDE_CODE_ENABLE_TELEMETRY', '1');
    expect(problem()).toContain('telemetry');
    writeFileSync(claude(), '{"env":{"CLAUDE_CODE_ENABLE_TELEMETRY":"1"}}');
    expect(problem()).toBeNull();
  });
  it('says what to do when the file broke after connecting', () => {
    connections.connect('claude');
    writeFileSync(claude(), '{ oops');
    expect(() => connections.disconnect('claude')).toThrow(CLAUDE);
    expect(text(claude())).toBe('{ oops');
  });
  it('writes through a link into a dotfiles folder', () => {
    const real = join(home, 'dotfiles.json');
    writeFileSync(real, '{}');
    symlinkSync(real, claude());
    connections.connect('claude');
    expect(lstatSync(claude()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(text(real)).env.ANTHROPIC_BASE_URL).toBe(CLAUDE);
  });
  it('says when the client is not on this computer', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'nowhere'));
    expect(connections.state('claude').problem).toContain('not found');
    expect(() => connections.connect('claude')).toThrow('not found');
    expect(existsSync(join(home, 'nowhere'))).toBe(false);
  });
});

describe('Codex settings', () => {
  const before =
    '# mine\nmodel = "gpt-5"\nnotes = """\n[not a table]\n"""\n\n[tui]\nopenai_base_url = "inside"\n';
  it('adds one line at the top level and restores the file exactly', () => {
    writeFileSync(codex(), before);
    connections.connect('codex');
    expect(text(codex())).toBe(`openai_base_url = "${CODEX}"\n${before}`);
    expect(connections.state('codex').connected).toBe(true);
    connections.disconnect('codex');
    expect(text(codex())).toBe(before);
  });
  it('replaces an address that was already set, and puts it back', () => {
    writeFileSync(codex(), `model = "x"\nopenai_base_url = 'https://eu.example/v1' # EU\n`);
    connections.connect('codex');
    expect(connections.route('codex')!.upstream).toBe('https://eu.example/v1');
    connections.disconnect('codex');
    expect(text(codex())).toContain('openai_base_url = "https://eu.example/v1"');
  });
  it('refuses a custom provider', () => {
    writeFileSync(codex(), 'model_provider = "azure"\n');
    expect(() => connections.connect('codex')).toThrow('azure');
  });
  it('knows where a ChatGPT sign-in goes, also when it changes later', () => {
    const auth = join(home, 'codex/auth.json');
    writeFileSync(auth, '{"tokens":{"id_token":"x"}}');
    expect(connections.state('codex').upstream).toBe(CHATGPT_API);
    connections.connect('codex');
    expect(connections.state('codex')).toMatchObject({ connected: true, upstream: CHATGPT_API });
    writeFileSync(auth, '{"auth_mode":"apikey","OPENAI_API_KEY":"x"}');
    expect(connections.state('codex').upstream).toBe(OPENAI_API);
    expect(connections.route('codex')!.upstream).toBe(OPENAI_API);
  });
});

it('remembers what to keep, and never stores what a settings file holds besides the address', () => {
  writeFileSync(claude(), '{"env":{"ANTHROPIC_API_KEY":"sk-ant-secret"}}');
  connections.keep = 'metadata';
  connections.connect('claude');
  expect(new Connections(join(home, 'data')).keep).toBe('metadata');
  expect(text(join(home, 'data/connections.json'))).not.toContain('secret');
  expect(() => connections.connect('cursor')).toThrow('claude, codex');
});

it.skipIf(process.platform === 'win32')('starts at login after Node.js moved', () => {
  const folder = (name: string, script?: string) => {
    const path = join(home, name);
    mkdirSync(path, { recursive: true });
    if (script) writeFileSync(join(path, 'node'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return path;
  };
  const real = `exec "${process.execPath}" "$@"`;
  const old = folder('old', 'exit 1');
  const current = folder('new node', real);
  const local = folder('node_modules/.bin', real);
  const script = join(home, 'cli.mjs');
  writeFileSync(
    script,
    'console.log(JSON.stringify([process.env.PATH, ...process.argv.slice(2)]))',
  );
  const path = [local, 'relative', folder('empty'), old, current].join(':');
  const [shell, ...args] = loginCommand([join(home, 'gone/node'), script, 'a b', '$x'], path);
  const run = (rest: string[]) =>
    spawnSync(shell, rest, { encoding: 'utf8', env: { PATH: '/nowhere' } });
  expect(JSON.parse(run(args).stdout)).toEqual([
    `${join(home, 'gone')}:${old}:${current}:/nowhere`,
    'a b',
    '$x',
  ]);
  const [, ...none] = loginCommand([join(old, 'node'), script], '');
  expect(run(none)).toMatchObject({ status: 1, stdout: '' });
  expect(run(none).stderr).toContain('Node.js 24 or newer was not found');
});

it('escapes the paths in login items', () => {
  expect(systemdArgument('/a b/100%/$x/"q"')).toBe('"/a b/100%%/$$x/\\"q\\""');
  expect(systemdUnit(['/usr/bin/node', '/x y'])).toContain('ExecStart="/usr/bin/node" "/x y"');
  expect(launchAgent(['/a&b'])).toContain('<string>/a&amp;b</string>');
});
