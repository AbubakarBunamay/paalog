import { spawn } from 'node:child_process';
import { openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ServiceState } from '../shared/contracts.js';
import { type Connections, replaceFile } from './connections.js';
import { addLoginItem, removeLoginItem, startsAtLogin } from './login-item.js';
import type { ServiceProxy } from './proxy.js';

const RunningSchema = z.object({
  pid: z.number().int().positive(),
  version: z.string(),
  dashboardPort: z.number().int(),
  /** Opens the dashboard. The file is readable only by its owner, like the recordings. */
  token: z.string(),
});
export type Running = z.infer<typeof RunningSchema>;

const stateFile = (dataDir: string) => join(dataDir, 'service.json');
export const logFile = (dataDir: string) => join(dataDir, 'service.log');

export const announce = (dataDir: string, running: Running) =>
  replaceFile(stateFile(dataDir), JSON.stringify(running));
export const retire = (dataDir: string) => rmSync(stateFile(dataDir), { force: true });

/** The PaaLog that is on for this data directory. It has to answer: process IDs and ports get reused. */
export async function findRunning(dataDir: string): Promise<Running | null> {
  try {
    const running = RunningSchema.parse(JSON.parse(readFileSync(stateFile(dataDir), 'utf8')));
    process.kill(running.pid, 0);
    const answer = await fetch(`http://127.0.0.1:${running.dashboardPort}/api/v1/health`, {
      signal: AbortSignal.timeout(2000),
    });
    const { name, pid } = (await answer.json()) as { name?: string; pid?: number };
    // Versions before 1.0 do not say which process answers.
    return name === 'paalog' && (pid ?? running.pid) === running.pid ? running : null;
  } catch {
    return null;
  }
}

/** A link for a browser. The token in it works once, since other accounts can read arguments. */
export async function launchLink(running: Running, route = ''): Promise<string> {
  const base = `http://127.0.0.1:${running.dashboardPort}`;
  const answer = await fetch(`${base}/api/v1/auth/launch`, {
    method: 'POST',
    headers: { 'x-paalog-bootstrap-token': running.token },
  });
  const { token } = (await answer.json()) as { token: string };
  return `${base}/#paalog_token=${token}${route ? `&next=${encodeURIComponent(route)}` : ''}`;
}

export const serviceCommand = (dataDir: string) => [
  process.execPath,
  process.argv[1],
  'start',
  '--foreground',
  '--data-dir',
  dataDir,
];

/** Starts PaaLog so that it outlives this command, and waits until it answers. */
export async function startInBackground(dataDir: string, extra: string[]): Promise<Running> {
  const log = openSync(logFile(dataDir), 'w', 0o600);
  const [node, ...args] = serviceCommand(dataDir);
  const child = spawn(node, [...args, ...extra], {
    detached: true,
    // Windows would open a console for it.
    windowsHide: true,
    // The folder this ran in may be removed or unmounted later.
    cwd: dataDir,
    stdio: ['ignore', log, log],
  });
  child.unref();
  let failed = false;
  child.once('exit', () => (failed = true));
  for (let attempt = 0; attempt < 200 && !failed; attempt++) {
    const running = await findRunning(dataDir);
    if (running?.pid === child.pid) return running!;
    await delay(75);
  }
  const reason = readFileSync(logFile(dataDir), 'utf8').trim().split('\n').at(-1);
  throw new Error(reason?.replace(/^paalog: /, '') || 'PaaLog did not start');
}

/** Ends a running PaaLog and waits, so its port is free again. */
export async function stopRunning(running: Running): Promise<void> {
  process.kill(running.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      process.kill(running.pid, 0);
    } catch {
      return;
    }
    await delay(50);
  }
  throw new Error(`PaaLog is still stopping (process ${running.pid})`);
}

/** What the dashboard may ask of the service. */
export class ServiceControl {
  constructor(
    private readonly connections: Connections,
    private readonly proxy: ServiceProxy,
    private readonly dataDir: string,
  ) {}

  state(): ServiceState {
    return {
      keep: this.connections.keep,
      clients: this.connections.states(),
      live: this.proxy.live(),
      startsAtLogin: startsAtLogin(),
    };
  }

  connect(id: string): void {
    connectClient(this.connections, id, this.dataDir);
  }

  disconnect(id: string): void {
    disconnectClient(this.connections, id);
  }

  setKeep(keep: ServiceState['keep']): void {
    this.connections.keep = keep;
  }
}

export function connectClient(connections: Connections, id: string, dataDir: string): boolean {
  connections.connect(id);
  return addLoginItem(serviceCommand(dataDir));
}

export function disconnectClient(connections: Connections, id: string): boolean {
  const changed = connections.disconnect(id);
  if (!connections.states().some(({ connected }) => connected)) removeLoginItem();
  return changed;
}
