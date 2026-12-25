import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Tests open real databases. This keeps them in one folder and removes it afterwards. */
export default function setup() {
  const temp = mkdtempSync(join(tmpdir(), 'paalog-tests-'));
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = temp;
  return () => rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
