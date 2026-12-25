#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer, type Server as NetServer } from 'node:net';
import { constants as osConstants, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command, InvalidArgumentError, Option } from 'commander';
import { SessionUpdateSchema, type Session, type Status } from '../shared/contracts.js';
import { MAX_EXCHANGE_BYTES } from '../shared/exchange.js';
import { compareSessions } from './comparison.js';
import { contextBlocks, diffContext } from './context.js';
import { createDashboardServer } from './dashboard.js';
import { seedDemo, seedHistory } from './demo.js';
import { buildExport } from './exporter.js';
import { importError, previewExchange } from './imports.js';
import { loadPrices } from './pricing.js';
import {
  childEnvironment,
  clientBaseUrl,
  clientCommand,
  providerPreset,
  PROVIDERS,
  resolveUpstream,
} from './providers.js';
import { createCaptureProxy, createServiceProxy } from './proxy.js';
import { validateUpstream } from './proxy-utils.js';
import { renderHtmlReport } from './report.js';
import { Storage } from './storage.js';
import {
  announce,
  connectClient,
  disconnectClient,
  findRunning,
  launchLink,
  retire,
  type Running,
  serviceCommand,
  ServiceControl,
  startInBackground,
  stopRunning,
} from './service.js';
import { CLIENT_IDS, claudeSettingsHaveAddress, Connections } from './connections.js';
import { addLoginItem, startsAtLogin } from './login-item.js';
import { VERSION } from './version.js';

const DEFAULT_DASHBOARD_PORT = 4317;
const DEFAULT_PROXY_PORT = 4318;

const program = new Command();

// ---------------------------------------------------------------- options

function integer(minimum: number, maximum: number) {
  return (value: string): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum)
      throw new InvalidArgumentError(`Use a whole number from ${minimum} to ${maximum}.`);
    return parsed;
  };
}
const port = integer(1, 65535);

const dataDirOption = () =>
  new Option('--data-dir <path>', 'where sessions are stored (default: ~/.paalog)').env(
    'PAALOG_DATA_DIR',
  );
const dashboardPortOption = (flags: string) =>
  new Option(flags, `dashboard port (default: ${DEFAULT_DASHBOARD_PORT}, or the next free one)`)
    .env('PAALOG_DASHBOARD_PORT')
    .argParser(port);

function dataDirectory(): string {
  const configured = program.opts<{ dataDir?: string }>().dataDir ?? join(homedir(), '.paalog');
  return resolve(configured.replace(/^~(?=$|[\\/])/, homedir()));
}

/** `--data-dir` is accepted before or after the subcommand. */
function withDataDir(command: Command): Command {
  // Without the environment here: it would count as the subcommand's value and override a
  // --data-dir given before the subcommand.
  return command
    .option('--data-dir <path>', 'where sessions are stored')
    .hook('preAction', (_, action) => {
      const { dataDir } = action.opts<{ dataDir?: string }>();
      if (dataDir) program.setOptionValue('dataDir', dataDir);
    });
}

function openStorage(directory = dataDirectory()): Storage {
  const storage = new Storage(directory);
  storage.recoverAbandoned();
  return storage;
}

/** Runs short commands against the store and always closes it. */
function withStorage<T>(work: (storage: Storage) => T): T {
  const storage = openStorage();
  try {
    return work(storage);
  } finally {
    storage.db.close();
  }
}

const titleOf = (session: Session) => session.title ?? session.name;

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
  } finally {
    prompt.close();
  }
}

// ---------------------------------------------------------------- services

/** Listens on a port. The servers take this listener over, so nothing can claim it in between. */
function claim(candidate: number): Promise<NetServer> {
  return new Promise((done, fail) => {
    const listener = createServer();
    listener.once('error', fail);
    listener.listen(candidate, '127.0.0.1', () => done(listener));
  });
}

/** A port the user chose must be available. A default moves to the next one that is. */
async function claimPort(
  chosen: number | undefined,
  fallback: number,
  other?: number,
): Promise<{ listener: NetServer; port: number }> {
  if (chosen !== undefined) {
    if (chosen === other) throw new Error(`Port ${chosen} is used for both services`);
    try {
      return { listener: await claim(chosen), port: chosen };
    } catch (error) {
      throw new Error(
        (error as NodeJS.ErrnoException).code === 'EACCES'
          ? `Port ${chosen} needs administrator rights. Choose one from 1024 up.`
          : `Port ${chosen} is already in use. Choose another one.`,
        { cause: error },
      );
    }
  }
  for (let candidate = fallback; candidate < fallback + 200; candidate++) {
    if (candidate === other) continue;
    const listener = await claim(candidate).catch(() => null);
    if (listener) return { listener, port: candidate };
  }
  throw new Error(`No free port found from ${fallback}. Choose one with a port option.`);
}

/** Fails when a port the user chose is taken. */
async function mustBeFree(chosen: number, other?: number): Promise<void> {
  const { listener } = await claimPort(chosen, chosen, other);
  await new Promise((done) => listener.close(done));
}

async function listening<T extends Server>(server: T): Promise<T> {
  if (!server.listening) await once(server, 'listening');
  return server;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(command as string, args as string[], { detached: true, stdio: 'ignore' });
  // The URL is always printed, so a machine without a browser is not an error.
  child.on('error', () => undefined);
  child.unref();
}

type ClaimedPort = Awaited<ReturnType<typeof claimPort>>;

async function startDashboard(
  storage: Storage,
  options: { port?: number; claimed?: ClaimedPort; open: boolean; sessionId?: string },
  status?: Pick<Status, 'mode' | 'capture'>,
  service?: ServiceControl,
) {
  loadPrices(storage.dataDir);
  const { listener, port: chosen } =
    options.claimed ?? (await claimPort(options.port, DEFAULT_DASHBOARD_PORT));
  const server = await listening(
    createDashboardServer({ storage, port: listener, status, service }),
  );
  const route = options.sessionId ? `/sessions/${options.sessionId}` : '';
  const link = (token: string) =>
    `http://127.0.0.1:${chosen}/#paalog_token=${encodeURIComponent(token)}${route ? `&next=${encodeURIComponent(route)}` : ''}`;
  const url = link(server.bootstrapToken);
  // Other accounts can read process arguments, so the browser gets a link that works once.
  if (options.open) openBrowser(link(server.launchToken()));
  return { server, url, port: chosen };
}

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const recorded = (requests: number, sessionId: string) =>
  requests
    ? `Recorded ${requests} request${requests === 1 ? '' : 's'}. Review with: paalog open ${sessionId}`
    : 'No requests reached PaaLog, so nothing was saved. Check that your client uses the client address above.';

function sessionName(value: string): string {
  const { success, data, error } = SessionUpdateSchema.shape.name.safeParse(value);
  if (!success) throw new InvalidArgumentError(error.issues[0].message);
  return data!;
}

function untilStopped(): Promise<void> {
  return new Promise((done) => {
    process.once('SIGINT', () => done());
    process.once('SIGTERM', () => done());
  });
}

type CaptureOptions = {
  upstream?: string;
  provider?: string;
  envVar?: string;
  proxyPort?: number;
  dashboardPort?: number;
  name?: string;
  capture: 'content' | 'metadata';
  open: boolean;
};

async function startCapture(options: CaptureOptions, defaultName?: string) {
  const preset = options.provider ? providerPreset(options.provider) : null;
  if (!preset && !options.upstream)
    throw new Error('Choose a --provider, or pass --upstream with the API address to forward to.');
  const upstream = resolveUpstream(preset, options.upstream);
  const { protocol, hostname, host } = validateUpstream(upstream);
  const local = hostname === 'localhost' || hostname === '[::1]' || hostname.startsWith('127.');
  // Hold both ports before creating a session that a busy port would leave empty.
  const forProxy = await claimPort(options.proxyPort, DEFAULT_PROXY_PORT, options.dashboardPort);
  const forDashboard = await claimPort(
    options.dashboardPort,
    DEFAULT_DASHBOARD_PORT,
    forProxy.port,
  );
  const proxyUrl = `http://127.0.0.1:${forProxy.port}`;
  const clientUrl = clientBaseUrl(preset, proxyUrl);
  const storage = openStorage();
  const proxy = await listening(
    createCaptureProxy({
      storage,
      port: forProxy.listener,
      upstream,
      sessionName: options.name ?? defaultName ?? preset?.label ?? host,
      captureMode: options.capture,
      autoTitle: !options.name,
    }),
  );
  const dashboard = await startDashboard(
    storage,
    {
      claimed: forDashboard,
      open: options.open,
      sessionId: proxy.sessionId,
    },
    {
      mode: 'capture',
      capture: {
        sessionId: proxy.sessionId,
        provider: preset?.id ?? 'custom',
        upstream,
        proxyUrl,
        clientUrl,
        captureMode: options.capture,
      },
    },
  );
  const lines = [
    `  Dashboard   ${dashboard.url}`,
    `  Forwards to ${upstream}`,
    `  Recording   ${options.capture === 'content' ? 'prompts and responses, with known credential patterns removed' : 'timings and sizes only'}`,
    ...(protocol === 'http:' && !local
      ? ['  Warning     this upstream is plain HTTP, so credentials travel unencrypted']
      : []),
  ];
  return {
    storage,
    preset,
    proxyUrl,
    clientUrl,
    lines,
    sessionId: proxy.sessionId,
    url: dashboard.url,
    /** Ends the recording and leaves the dashboard up. Returns how many requests were saved. */
    async finish() {
      await closeServer(proxy);
      dashboard.server.endCapture();
      return proxy.finish();
    },
    async close() {
      await closeServer(dashboard.server);
      storage.db.close();
    },
  };
}

const captureOptions = (command: Command) =>
  withDataDir(command)
    .option('--provider <id>', 'preset from `paalog providers`')
    .addOption(
      new Option('--upstream <url>', 'API address to forward to; overrides the preset').env(
        'PAALOG_UPSTREAM',
      ),
    )
    .addOption(
      new Option(
        '--proxy-port <number>',
        `port your client connects to (default: ${DEFAULT_PROXY_PORT}, or the next free one)`,
      )
        .env('PAALOG_PROXY_PORT')
        .argParser(port),
    )
    .addOption(dashboardPortOption('--dashboard-port <number>'))
    .option('--name <name>', 'session name (default: the first prompt)', sessionName)
    .addOption(
      new Option('--capture <mode>', 'content keeps redacted bodies; metadata keeps none')
        .choices(['content', 'metadata'])
        .default('content'),
    )
    .option('--no-open', 'do not open a browser');

// ---------------------------------------------------------------- commands

program
  .name('paalog')
  .description('See what your AI agent sends and receives. Runs locally and stores locally.')
  .version(VERSION)
  .enablePositionalOptions()
  .addOption(dataDirOption())
  .showHelpAfterError('Run paalog --help for usage.')
  .addHelpText(
    'after',
    `
Examples:
  paalog demo                                  look around with sample sessions
  paalog start                                 stay on and record connected clients
  paalog connect claude                        record every Claude Code session
  paalog run --provider anthropic -- claude    record one command
  paalog proxy --provider ollama               record any client you point at it
  paalog open                                  review saved sessions`,
  );

withDataDir(program.command('demo'))
  .description('open the dashboard with sample sessions; contacts no provider')
  .addOption(dashboardPortOption('--port <number>'))
  .option('--no-open', 'do not open a browser')
  .action(async (options: { port?: number; open: boolean }) => {
    // Always a subdirectory, so samples cannot mix with real sessions.
    const storage = new Storage(join(dataDirectory(), 'demo'));
    seedDemo(storage);
    // Many small writes are slow on some disks.
    storage.transaction(() => seedHistory(storage));
    const { server, url } = await startDashboard(storage, options, {
      mode: 'demo',
      capture: null,
    });
    console.log(`PaaLog demo\n\n  Dashboard   ${url}\n\nPress Ctrl+C to stop.`);
    await untilStopped();
    await closeServer(server);
    storage.db.close();
  });

captureOptions(program.command('run'))
  .description('run a command and record the API traffic it sends')
  .option('--env-var <name>', 'base-URL variable your client reads; overrides the preset')
  .option(
    '--keep-open',
    'keep the dashboard running after the command exits (default: when it opened a browser from a terminal)',
  )
  .option('--no-keep-open', 'stop as soon as the command exits')
  .argument('<command...>', 'command to run, after --')
  .passThroughOptions()
  .action(async (argv: string[], options: CaptureOptions & { keepOpen?: boolean }) => {
    const capture = await startCapture(options, argv[0].split(/[\\/]/).at(-1));
    const variable = options.envVar ?? capture.preset?.envVar;
    const command = clientCommand(argv, capture.clientUrl, {
      variable,
      local: capture.preset?.local,
      hasKey: Boolean(process.env.OPENAI_API_KEY),
      settingsWin: claudeSettingsHaveAddress(),
    });
    // stderr keeps the child's stdout clean for pipes.
    console.error(
      [
        `PaaLog is recording ${argv[0]}`,
        '',
        ...capture.lines,
        command !== argv
          ? `  Client      ${capture.clientUrl}, passed to the client for this run`
          : variable
            ? `  Client      ${variable}=${capture.clientUrl}`
            : '  Client      no base-URL variable set. Pass --env-var, or read PAALOG_PROXY_URL in your client',
        '',
      ].join('\n'),
    );
    const child = spawn(command[0], command.slice(1), {
      stdio: 'inherit',
      shell: false,
      env: childEnvironment(process.env, capture.proxyUrl, variable, capture.clientUrl),
    });
    // Ctrl+C in a terminal already reaches the child; stay alive to save its last requests.
    const ignore = () => undefined;
    let terminated = false;
    const terminate = () => {
      terminated = true;
      child.kill('SIGTERM');
    };
    process.on('SIGINT', ignore);
    process.on('SIGTERM', terminate);
    let started = true;
    const exitCode = await new Promise<number>((done) => {
      child.once('error', (error: NodeJS.ErrnoException) => {
        started = false;
        console.error(
          error.code === 'ENOENT'
            ? `paalog: command not found: ${argv[0]}`
            : `paalog: could not start ${argv[0]}: ${error.message}`,
        );
        done(error.code === 'ENOENT' ? 127 : 126);
      });
      child.once('exit', (code, signal) =>
        done(code ?? 128 + (signal ? (osConstants.signals[signal] ?? 0) : 0)),
      );
    });
    const requests = await capture.finish();
    if (started) console.error(`\n${recorded(requests, capture.sessionId)}`);
    // Someone watching in a browser is about to read the result, so do not take it away.
    const watching = options.open && process.stdin.isTTY && process.stdout.isTTY && requests > 0;
    const stopped = !terminated && (options.keepOpen ?? watching) ? untilStopped() : null;
    process.off('SIGINT', ignore);
    process.off('SIGTERM', terminate);
    if (stopped) {
      console.error(
        `The dashboard is still open at ${capture.url}\n\nPress Ctrl+C to stop. Use --no-keep-open to skip this.`,
      );
      await stopped;
    }
    await capture.close();
    process.exitCode = exitCode;
  });

captureOptions(program.command('proxy'))
  .description('record any client that you point at the printed address')
  .action(async (options: CaptureOptions) => {
    const capture = await startCapture(options);
    const variable = capture.preset?.envVar;
    console.log(
      [
        'PaaLog is waiting for requests',
        '',
        `  Client URL  ${capture.clientUrl}`,
        ...(variable ? [`              export ${variable}=${capture.clientUrl}`] : []),
        ...capture.lines,
        '',
        'Press Ctrl+C to stop.',
      ].join('\n'),
    );
    await untilStopped();
    console.log(`\n${recorded(await capture.finish(), capture.sessionId)}`);
    await capture.close();
  });

// ---------------------------------------------------------------- always on

const KEEPS: Record<string, string> = {
  content: 'prompts and responses, with known credential patterns removed',
  metadata: 'timings and sizes only',
  nothing: 'nothing, recording is paused',
};

function describe(running: Running, dataDir: string): string {
  const connections = new Connections(dataDir);
  const clients = connections.states().map((client) => {
    const state = client.connected
      ? 'connected'
      : (client.problem ?? `not connected. Run: paalog connect ${client.id}`);
    return `  ${client.label.padEnd(12)}${state}`;
  });
  return [
    'PaaLog is on',
    '',
    `  Dashboard   http://127.0.0.1:${running.dashboardPort}/#paalog_token=${running.token}`,
    `  Keeps       ${KEEPS[connections.keep]}`,
    ...clients,
    ...(clients.length &&
    connections.states().some(({ connected }) => connected) &&
    !startsAtLogin()
      ? [
          '',
          'Connected clients need PaaLog. After a restart, run paalog start before you use them.',
        ]
      : []),
  ].join('\n');
}

/** Runs in this process until it is told to stop. */
async function serve(options: { dashboardPort?: number }): Promise<void> {
  const storage = openStorage();
  const connections = new Connections(storage.dataDir);
  const forProxy = await claimPort(connections.port, connections.port);
  const forDashboard = await claimPort(
    options.dashboardPort,
    DEFAULT_DASHBOARD_PORT,
    forProxy.port,
  );
  const proxy = await listening(
    createServiceProxy({
      storage,
      port: forProxy.listener,
      route: (id) => connections.route(id),
      keep: () => connections.keep,
    }),
  );
  const dashboard = await startDashboard(
    storage,
    { claimed: forDashboard, open: false },
    { mode: 'always', capture: null },
    new ServiceControl(connections, proxy, storage.dataDir),
  );
  // Clients rely on this process, so one failed request must not take it down.
  process.on('uncaughtException', (error) => console.error('paalog:', error));
  process.on('unhandledRejection', (error) => console.error('paalog:', error));
  announce(storage.dataDir, {
    pid: process.pid,
    version: VERSION,
    dashboardPort: dashboard.port,
    token: dashboard.server.bootstrapToken,
  });
  await untilStopped();
  retire(storage.dataDir);
  await closeServer(proxy);
  await proxy.finish();
  await closeServer(dashboard.server);
  storage.db.close();
  process.exit(0);
}

/** The PaaLog that is on, started or replaced by this version when needed. */
async function ensureRunning(dataDir: string, extra: string[] = []): Promise<Running> {
  const running = await findRunning(dataDir);
  if (running?.version === VERSION && !extra.length) return running;
  if (running) await stopRunning(running);
  return startInBackground(dataDir, extra);
}

async function turnOn(
  dataDir: string,
  options: { dashboardPort?: number; open: boolean },
): Promise<void> {
  const running = await ensureRunning(
    dataDir,
    options.dashboardPort ? ['--dashboard-port', String(options.dashboardPort)] : [],
  );
  // Node or PaaLog may have moved since, such as after an update.
  if (new Connections(dataDir).states().some(({ connected }) => connected))
    addLoginItem(serviceCommand(dataDir));
  console.log(describe(running, dataDir));
  if (options.open) openBrowser(await launchLink(running, '/connect'));
}

/** Puts a PaaLog that was on back the way it was, after a change to it failed. */
async function bringBack(dataDir: string, was: Running, moved: boolean): Promise<void> {
  const now = await findRunning(dataDir);
  if (now && (now.pid === was.pid || !moved)) return;
  if (now) await stopRunning(now);
  await startInBackground(dataDir, ['--dashboard-port', String(was.dashboardPort)]).catch(() =>
    startInBackground(dataDir, []),
  );
}

withDataDir(program.command('start'))
  .description('stay on in the background and record every connected client')
  .addOption(dashboardPortOption('--dashboard-port <number>'))
  .addOption(
    new Option(
      '--port <number>',
      'port that connected clients use; changing it reconnects them (default: 4316)',
    ).argParser(port),
  )
  .addOption(
    new Option('--capture <mode>', 'what to keep; remembered').choices([
      'content',
      'metadata',
      'nothing',
    ]),
  )
  .option('--foreground', 'stay in this terminal instead of the background')
  .option('--no-open', 'do not open a browser')
  .action(
    async (options: {
      dashboardPort?: number;
      port?: number;
      capture?: 'content' | 'metadata' | 'nothing';
      foreground?: boolean;
      open: boolean;
    }) => {
      const dataDir = dataDirectory();
      openStorage(dataDir).db.close();
      const connections = new Connections(dataDir);
      const before = connections.port;
      const running = await findRunning(dataDir);
      const moving = options.port !== undefined && options.port !== before;
      // Not a failure, or the system would keep trying to start it.
      if (options.foreground && running && !moving) return console.log('PaaLog is already on');
      // Both ports are checked while everything still works. Clients send credentials to theirs.
      if (moving) await mustBeFree(options.port!, options.dashboardPort);
      if (options.dashboardPort && options.dashboardPort !== running?.dashboardPort)
        await mustBeFree(options.dashboardPort, options.port ?? before);
      try {
        if (options.capture) connections.keep = options.capture;
        if (moving) {
          connections.move(options.port!);
          if (running) await stopRunning(running);
        }
        await (options.foreground ? serve(options) : turnOn(dataDir, options));
      } catch (error) {
        if (moving) connections.move(before);
        if (running) await bringBack(dataDir, running, moving).catch(() => undefined);
        throw error;
      }
    },
  );

withDataDir(program.command('restart'))
  .description('turn PaaLog off and on again; clients stay connected')
  .option('--no-open', 'do not open a browser')
  .action(async (options: { open: boolean }) => {
    const dataDir = dataDirectory();
    openStorage(dataDir).db.close();
    const running = await findRunning(dataDir);
    if (running) await stopRunning(running);
    const { dashboardPort } = running ?? {};
    await turnOn(dataDir, {
      open: options.open,
      dashboardPort: dashboardPort === DEFAULT_DASHBOARD_PORT ? undefined : dashboardPort,
    });
  });

withDataDir(program.command('status'))
  .description('say whether PaaLog is on and which clients are connected')
  .action(async () => {
    const dataDir = dataDirectory();
    const running = await findRunning(dataDir);
    if (running) return console.log(describe(running, dataDir));
    const waiting = new Connections(dataDir).states().filter((client) => client.connected);
    console.log(
      waiting.length
        ? `PaaLog is off, and ${waiting.map(({ label }) => label).join(' and ')} cannot reach a model without it.\nRun: paalog start, or: paalog disconnect`
        : 'PaaLog is off. Run: paalog start',
    );
    process.exitCode = waiting.length ? 1 : 0;
  });

withDataDir(program.command('connect'))
  .description('record every session of a client, now and later')
  .argument('<client>', CLIENT_IDS.join(' or '))
  .option('--yes', 'skip the confirmation')
  .action(async (id: string, options: { yes?: boolean }) => {
    const dataDir = dataDirectory();
    openStorage(dataDir).db.close();
    const connections = new Connections(dataDir);
    const client = connections.state(id);
    if (client.problem) throw new Error(client.problem);
    if (!client.connected) {
      console.log(
        `This adds to ${client.file}\n\n${client.line.replace(/^/gm, '  ')}\n\n${client.label} then sends its requests through PaaLog, which forwards them to ${client.upstream}.\nPaaLog also starts when you log in, because ${client.label} cannot work without it while connected.\n`,
      );
      if (!options.yes && !(await confirm(`Connect ${client.label}?`)))
        return console.log('Nothing changed. Pass --yes to connect without a question.');
    }
    // Before the client is pointed here, so it never finds the address empty.
    const running = await ensureRunning(dataDir);
    connectClient(connections, id, dataDir);
    console.log(
      `${client.label} is connected. New sessions appear in PaaLog by themselves${id === 'codex' ? '. Restart sessions that are already open' : ', and open ones from their next message'}.\n\n${describe(running, dataDir)}${client.limit ? `\n\n${client.limit}.` : ''}${corporateProxy()}\n\nTo undo this: paalog disconnect ${id}`,
    );
  });

/** PaaLog connects to the provider itself, which such a network does not allow. */
const corporateProxy = () =>
  process.env.HTTPS_PROXY || process.env.https_proxy
    ? '\n\nHTTPS_PROXY is set. PaaLog does not use it, so this only works if your network also allows direct connections.'
    : '';

/** Open sessions hold on to the address they started with. */
const RESTART = 'Sessions that are still open need PaaLog until you restart them.';

withDataDir(program.command('disconnect'))
  .description('put back the settings of a client, or of all of them')
  .argument('[client]', CLIENT_IDS.join(' or '))
  .action((id: string | undefined) => {
    const connections = new Connections(dataDirectory());
    const done = (id ? [id] : CLIENT_IDS).filter((item) => disconnectClient(connections, item));
    if (!done.length) return console.log('Nothing was connected.');
    const names = done.map((item) => connections.state(item).label).join(' and ');
    console.log(`${names} ${done.length > 1 ? 'are' : 'is'} disconnected. ${RESTART}`);
  });

withDataDir(program.command('stop'))
  .description('disconnect every client and turn PaaLog off')
  .action(async () => {
    const dataDir = dataDirectory();
    const connections = new Connections(dataDir);
    const done = CLIENT_IDS.filter((id) => {
      try {
        return disconnectClient(connections, id);
      } catch (error) {
        console.error(`paalog: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        return false;
      }
    });
    const running = await findRunning(dataDir);
    if (running) await stopRunning(running);
    if (!running && !done.length) return console.log('PaaLog was not on.');
    const names = done.map((id) => connections.state(id).label).join(' and ');
    console.log(
      `PaaLog is off.${names ? ` ${names} ${done.length > 1 ? 'work' : 'works'} directly again. Restart sessions that are still open.\nPaaLog does not connect ${done.length > 1 ? 'them' : 'it'} again by itself. To keep clients connected next time, use: paalog restart` : ''}`,
    );
  });

withDataDir(program.command('open'))
  .description('review saved sessions; records nothing')
  .argument('[session-id]', 'session to show first')
  .addOption(dashboardPortOption('--port <number>'))
  .option('--no-open', 'do not open a browser')
  .action(async (given: string | undefined, options: { port?: number; open: boolean }) => {
    const storage = openStorage();
    const sessionId = given && storage.resolveId('session', given);
    const running = options.port ? null : await findRunning(storage.dataDir);
    if (running) {
      storage.db.close();
      const link = () => launchLink(running, sessionId ? `/sessions/${sessionId}` : '');
      console.log(`PaaLog is already on\n\n  Dashboard   ${await link()}`);
      if (options.open) openBrowser(await link());
      return;
    }
    const { server, url } = await startDashboard(storage, { ...options, sessionId });
    console.log(`PaaLog\n\n  Dashboard   ${url}\n\nPress Ctrl+C to stop.`);
    await untilStopped();
    await closeServer(server);
    storage.db.close();
  });

withDataDir(program.command('doctor'))
  .description('check that this machine can run PaaLog; contacts no provider')
  .action(async () => {
    const checks: Array<[boolean, string, string]> = [
      [Number(process.versions.node.split('.')[0]) >= 24, 'Node.js 24 or newer', process.version],
    ];
    try {
      const storage = new Storage(dataDirectory());
      loadPrices(storage.dataDir);
      storage.db.close();
      checks.push([true, 'Storage', dataDirectory()]);
    } catch (error) {
      checks.push([false, 'Storage', error instanceof Error ? error.message : 'unavailable']);
    }
    for (const [label, number] of [
      ['Dashboard port', DEFAULT_DASHBOARD_PORT],
      ['Proxy port', DEFAULT_PROXY_PORT],
    ] as const) {
      const listener = await claim(number).catch(() => null);
      listener?.close();
      checks.push([true, label, listener ? String(number) : `${number} is busy; the next is used`]);
    }
    for (const [ok, label, detail] of checks)
      console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}: ${detail}`);
    if (checks.some(([ok]) => !ok)) process.exitCode = 1;
  });

const providers = program
  .command('providers')
  .description('list provider presets')
  .option('--json', 'print JSON')
  .action(listProviders);
providers.command('list', { hidden: true }).option('--json', 'print JSON').action(listProviders);
function listProviders(options: { json?: boolean }): void {
  const items = PROVIDERS.map((provider) => ({
    ...provider,
    credentialPresent: provider.credentialEnv ? Boolean(process.env[provider.credentialEnv]) : null,
  }));
  if (options.json || providers.opts<{ json?: boolean }>().json) return print({ items });
  const width = Math.max(...items.map((item) => item.id.length));
  for (const item of items)
    console.log(`${item.id.padEnd(width)}  ${item.status.padEnd(12)}  ${item.note}`);
}

const sessions = program
  .command('sessions')
  .description('list, show or delete saved sessions; lists them by default');
withDataDir(sessions.command('list', { isDefault: true }))
  .description('list saved sessions, newest first')
  .option('--json', 'print JSON')
  .option('--limit <number>', 'how many to show', integer(1, 500), 50)
  .action((options: { json?: boolean; limit: number }) => {
    const items = withStorage((storage) => storage.listSessions({ limit: options.limit }));
    if (options.json) return print({ items });
    if (!items.length) return console.log('No sessions yet. Start with: paalog demo');
    for (const item of items)
      console.log(
        `${item.id}  ${item.state.padEnd(11)}  ${String(item.requestCount).padStart(4)} req  ${titleOf(item)}`,
      );
    console.log('\nCommands accept the start of an ID, such as the first eight characters.');
  });
withDataDir(sessions.command('show'))
  .description('list the requests in a session, with their IDs')
  .argument('<id>')
  .option('--json', 'print JSON')
  .action((given: string, options: { json?: boolean }) => {
    const { session, items } = withStorage((storage) => {
      const sessionId = storage.resolveId('session', given);
      return { session: storage.getSession(sessionId)!, items: storage.listRequests(sessionId) };
    });
    if (options.json) return print({ session, items });
    console.log(`${titleOf(session)}\n`);
    for (const item of items)
      console.log(
        `#${String(item.sequence).padEnd(4)} ${item.id}  ${item.lifecycle.padEnd(11)}  ${item.summary ?? `${item.method} ${item.route}`}`,
      );
  });
withDataDir(sessions.command('delete'))
  .description('delete a session and everything recorded in it')
  .argument('<id>')
  .option('--yes', 'skip the confirmation')
  .action(async (given: string, options: { yes?: boolean }) => {
    const session = withStorage((storage) => {
      const sessionId = storage.resolveId('session', given);
      if (storage.isRecording(sessionId))
        throw new Error('This session is still recording. Stop the capture first.');
      return storage.getSession(sessionId)!;
    });
    const question = `Delete "${titleOf(session)}" and its ${counted(session.requestCount, 'request')}? This cannot be undone.`;
    if (!options.yes && !(await confirm(question)))
      throw new Error('Nothing deleted. Confirm at the prompt or pass --yes.');
    const alone = !(await findRunning(dataDirectory()));
    withStorage((storage) => {
      storage.alone = alone;
      storage.deleteSession(session.id);
    });
    console.log(`Deleted ${session.id}`);
  });

/** A replaced file keeps its old permissions unless they are tightened first. */
function writePrivately(path: string, text: string): void {
  if (process.platform !== 'win32' && existsSync(path) && statSync(path).isFile())
    chmodSync(path, 0o600);
  writeFileSync(path, text, { mode: 0o600 });
}

withDataDir(program.command('export'))
  .description('write a session to a file; prompts and responses are left out by default')
  .argument('<id>')
  .option('--out <path>', 'JSON file that `paalog import` can read')
  .option('--html-out <path>', 'readable report as one HTML file')
  .option('--include-content', 'include recorded prompts and responses')
  .option('--acknowledge-sensitive-content', 'confirm that you will review content before sharing')
  .option('--force', 'replace files that already exist')
  .action(
    (
      given: string,
      options: {
        out?: string;
        htmlOut?: string;
        includeContent?: boolean;
        acknowledgeSensitiveContent?: boolean;
        force?: boolean;
      },
    ) => {
      if (!options.out && !options.htmlOut) throw new Error('Pass --out, --html-out, or both');
      if (options.includeContent && !options.acknowledgeSensitiveContent)
        throw new Error(
          'Recorded content can hold secrets that redaction missed. Add --acknowledge-sensitive-content to export it.',
        );
      const profile = options.includeContent ? 'content' : 'summary';
      const targets = [options.out, options.htmlOut].flatMap((path) =>
        path ? [resolve(path)] : [],
      );
      if (targets.length === 2 && targets[0] === targets[1])
        throw new Error('--out and --html-out name the same file');
      const taken = targets.find((path) => existsSync(path));
      if (taken && !options.force)
        throw new Error(`${taken} already exists. Pass --force to replace it.`);
      const exported = withStorage((storage) =>
        buildExport(storage, storage.resolveId('session', given), profile),
      )!;
      if (options.out) {
        writePrivately(resolve(options.out), JSON.stringify(exported, null, 2));
        console.log(`Wrote ${resolve(options.out)}`);
      }
      if (options.htmlOut) {
        writePrivately(
          resolve(options.htmlOut),
          renderHtmlReport(exported, loadPrices(dataDirectory())),
        );
        console.log(`Wrote ${resolve(options.htmlOut)}`);
      }
    },
  );

withDataDir(program.command('import'))
  .description('check an exported session, then add it with --yes')
  .argument('<file>')
  .option('--yes', 'add the session')
  .option('--force', 'add it again when it is already here')
  .option('--json', 'print JSON')
  .action((file: string, options: { yes?: boolean; force?: boolean; json?: boolean }) => {
    const path = resolve(file);
    if (statSync(path).size > MAX_EXCHANGE_BYTES)
      throw new Error('This file exceeds the 64 MiB import limit');
    let preview: ReturnType<typeof previewExchange>;
    try {
      preview = previewExchange(JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) {
      throw new Error(importError(error), { cause: error });
    }
    const { hash, bytes, summary } = preview;
    const existing = withStorage((storage) => storage.findImported(preview.exchange.session.id));
    if (!options.yes) {
      if (options.json)
        return print({ mode: 'preview', hash, bytes, summary, existing: existing?.id ?? null });
      return console.log(
        `${summary.name}\n  ${counted(summary.requestCount, 'request')}, ${counted(summary.diagnosticCount, 'finding')}, ${summary.contentBlockCount} recorded prompts and responses\n\n${existing ? `Already here as ${existing.id}. Run again with --yes --force to add another copy.` : 'Nothing was saved. Run again with --yes to import.'}`,
      );
    }
    if (existing && !options.force)
      throw new Error(
        `This session is already here as ${existing.id}. Pass --force to add another copy.`,
      );
    const sessionId = withStorage((storage) => storage.importExchange(preview.exchange));
    if (options.json) return print({ mode: 'committed', sessionId, hash, summary });
    console.log(`Imported as ${sessionId}. Open it with: paalog open ${sessionId}`);
  });

withDataDir(program.command('compare'))
  .description('compare two sessions')
  .argument('<left-id>')
  .argument('<right-id>')
  .option('--json', 'print JSON')
  .action((leftId: string, rightId: string, options: { json?: boolean }) => {
    const result = withStorage((storage) => {
      const [left, right] = [leftId, rightId].map((given) => {
        const sessionId = storage.resolveId('session', given);
        return {
          session: storage.getSession(sessionId)!,
          requests: storage.listRequests(sessionId),
        };
      });
      return compareSessions(left, right);
    });
    if (options.json) return print(result);
    const { left, right, caveats } = result;
    const row = (label: string, a: unknown, b: unknown) =>
      `  ${label.padEnd(14)}${String(a ?? 'unknown').padEnd(20)}${b ?? 'unknown'}`;
    console.log(
      [
        `A  ${titleOf(left.session)}`,
        `B  ${titleOf(right.session)}`,
        '',
        row('', 'A', 'B'),
        row('Requests', left.session.requestCount, right.session.requestCount),
        row('Errors', left.session.errorCount, right.session.errorCount),
        row('Duration ms', left.session.durationMs, right.session.durationMs),
        row('Input tokens', left.session.tokens?.input, right.session.tokens?.input),
        row('Output tokens', left.session.tokens?.output, right.session.tokens?.output),
        '',
        ...caveats,
      ].join('\n'),
    );
  });

function findRequest(storage: Storage, given: string) {
  const [, session, sequence] = /^(.+)#(\d+)$/.exec(given) ?? [];
  if (!session) return storage.getRequest(storage.resolveId('request', given))!;
  const found = storage
    .listRequests(storage.resolveId('session', session))
    .find((request) => request.sequence === Number(sequence));
  if (!found) throw new Error(`Session ${session} has no request ${sequence}`);
  return storage.getRequest(found.id)!;
}

withDataDir(program.command('diff'))
  .description('show what changed in the context between two requests')
  .argument('<left>', 'request ID, or a session ID and number such as ses_1a2b3c4d#3')
  .argument('<right>')
  .option('--json', 'print JSON')
  .action((leftId: string, rightId: string, options: { json?: boolean }) => {
    const result = withStorage((storage) => {
      const [left, right] = [leftId, rightId].map((requestId) => {
        const request = findRequest(storage, requestId);
        return contextBlocks(request.protocol, request.content);
      });
      return diffContext(left, right);
    });
    if (options.json) return print(result);
    const line = (mark: string, block: { role: string; kind: string; bytes: number }) =>
      console.log(`${mark} ${block.role} ${block.kind} (${block.bytes} B)`);
    for (const block of result.added) line('+', block);
    for (const block of result.removed) line('-', block);
    for (const { after } of result.modified) line('~', after);
    if (!result.added.length && !result.removed.length && !result.modified.length)
      console.log('No differences in the recorded context.');
  });

withDataDir(program.command('prune'))
  .description('list old sessions, then delete them with --yes')
  .option('--older-than <days>', 'age in days', integer(0, 36_500), 30)
  .option('--limit <number>', 'most sessions to delete at once', integer(1, 1000), 100)
  .option('--yes', 'delete the listed sessions')
  .option('--json', 'print JSON')
  .action(async (options: { olderThan: number; limit: number; yes?: boolean; json?: boolean }) => {
    const before = new Date(Date.now() - options.olderThan * 86_400_000).toISOString();
    const alone = !(await findRunning(dataDirectory()));
    const { candidates, deleted } = withStorage((storage) => {
      storage.alone = alone;
      const found = storage.retentionCandidates(before, options.limit);
      return {
        candidates: found,
        deleted: options.yes ? storage.pruneSessions(found.map((session) => session.id)) : 0,
      };
    });
    if (options.json)
      return print({
        mode: options.yes ? 'committed' : 'preview',
        before,
        candidates: candidates.map(({ id, name, state, createdAt }) => ({
          id,
          name,
          state,
          createdAt,
        })),
        deleted,
      });
    if (!candidates.length)
      return console.log(
        `No finished sessions older than ${counted(Number(options.olderThan), 'day')}.`,
      );
    for (const session of candidates)
      console.log(`${session.id}  ${session.createdAt.slice(0, 10)}  ${titleOf(session)}`);
    console.log(
      options.yes ? `\nDeleted ${deleted}.` : '\nNothing was deleted. Run again with --yes.',
    );
  });

/** File system errors name a system call. People need the path and the problem. */
function explain(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { code, path } = error as NodeJS.ErrnoException;
  if (code === 'ENOENT' && path)
    return `${path} does not exist${existsSync(dirname(path)) ? '' : ', and neither does its folder'}`;
  if ((code === 'EACCES' || code === 'EPERM') && path) return `No permission to use ${path}`;
  if (code === 'EISDIR') return 'That path is a folder. Give a file name';
  return error.message;
}

program.parseAsync().catch((error: unknown) => {
  console.error(`paalog: ${explain(error)}`);
  // Exit now: a failed start can leave a listener open.
  process.exit(1);
});
