import { readFileSync } from 'node:fs';

/** package.json sits two levels above src/server and three above dist/server/server. */
function readVersion(): string {
  for (const path of ['../../package.json', '../../../package.json'])
    try {
      const parsed = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
      if (typeof parsed.version === 'string') return parsed.version;
    } catch {
      /* try the next layout */
    }
  return '0.0.0';
}

export const VERSION = readVersion();
