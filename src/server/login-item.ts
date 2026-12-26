import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { replaceFile } from './connections.js';

/**
 * Starts PaaLog when someone logs in, since connected clients need it. Both systems pick up a file
 * at the next login, so nothing has to run now.
 */
type Place = { file: string; link?: string; text: (command: string[]) => string };

/**
 * Version managers and Homebrew put each version of Node.js in a folder of its own and remove it
 * after an update. So this looks for one that works at every login, first in the folders that had
 * one when PaaLog was set up. They stay in PATH for the next time this file is written.
 */
const FIND_NODE = [
  'PATH="$1:$PATH"; export PATH; shift; set -f; IFS=:;',
  'for folder in $PATH; do',
  '"$folder/node" -e "process.exit(parseInt(process.versions.node) < 24 ? 1 : 0)" 2>/dev/null &&',
  'exec "$folder/node" "$@"; done;',
  'echo "paalog: Node.js 24 or newer was not found. Install it, then run: paalog start" >&2; exit 1',
].join(' ');

export function loginCommand([node, ...args]: string[], path = process.env.PATH ?? ''): string[] {
  const others = path
    .split(delimiter)
    .filter((folder) => isAbsolute(folder) && !folder.includes('node_modules'))
    .filter((folder) => existsSync(join(folder, 'node')));
  const folders = [...new Set([dirname(node), ...others])].join(':');
  return ['/bin/sh', '-c', FIND_NODE, 'paalog', folders, ...args];
}

/** systemd expands % and $ inside a quoted argument. */
export const systemdArgument = (value: string) =>
  `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function systemdUnit(command: string[]): string {
  return `[Unit]
Description=PaaLog, records the AI clients connected to it

[Service]
ExecStart=${command.map(systemdArgument).join(' ')}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
}

export function launchAgent(command: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>paalog</string>
  <key>ProgramArguments</key>
  <array>
${command.map((part) => `    <string>${xml(part)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
</dict>
</plist>
`;
}

function place(): Place | null {
  if (process.platform === 'darwin')
    return { file: join(homedir(), 'Library/LaunchAgents/paalog.plist'), text: launchAgent };
  if (process.platform === 'linux' && existsSync('/run/systemd/system')) {
    const folder = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd/user');
    return {
      file: join(folder, 'paalog.service'),
      link: join(folder, 'default.target.wants/paalog.service'),
      text: systemdUnit,
    };
  }
  return null;
}

const present = (path: string) => Boolean(lstatSync(path, { throwIfNoEntry: false }));

export function startsAtLogin(): boolean {
  const item = place();
  return Boolean(item && present(item.file) && (!item.link || present(item.link)));
}

/** Returns false where PaaLog does not know how to start by itself. */
export function addLoginItem(command: string[]): boolean {
  const item = place();
  if (!item) return false;
  replaceFile(item.file, item.text(loginCommand(command)), 0o644);
  if (item.link && !present(item.link)) {
    mkdirSync(dirname(item.link), { recursive: true });
    symlinkSync(item.file, item.link);
  }
  return true;
}

export function removeLoginItem(): void {
  const item = place();
  if (!item) return;
  if (item.link) rmSync(item.link, { force: true });
  rmSync(item.file, { force: true });
}
