// Packs the project, installs the tarball somewhere clean and records one request with it.
// Contacts only the npm registry, for the runtime dependencies.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temp = mkdtempSync(join(tmpdir(), 'paalog-packaged-'));
const windows = process.platform === 'win32';
const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8', shell: windows });
const upstream = createServer((req, res) => {
  req.resume().on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      '{"content":[{"type":"text","text":"Hi"}],"usage":{"input_tokens":3,"output_tokens":1}}',
    );
  });
});

function check(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  // dist must already be built; skipping scripts keeps this from building it twice.
  const [packed] = JSON.parse(
    npm(['pack', '--json', '--ignore-scripts', '--pack-destination', temp], process.cwd()),
  );
  const files = packed.files.map((file) => file.path);
  for (const needed of [
    'dist/client/index.html',
    'dist/server/server/cli.js',
    'dist/THIRD_PARTY_LICENSES.txt',
    'LICENSE',
  ])
    check(files.includes(needed), `The package is missing ${needed}`);
  const unexpected = files.filter((file) =>
    /^(src|scripts)\/|\.map$|\.test\.|\.sqlite|\.env/.test(file),
  );
  check(!unexpected.length, `The package should not contain ${unexpected.join(', ')}`);

  npm(['init', '-y'], temp);
  npm(['install', '--no-audit', '--no-fund', join(temp, packed.filename)], temp);
  const { name } = JSON.parse(readFileSync('package.json', 'utf8'));
  const cli = join(temp, 'node_modules', name, 'dist/server/server/cli.js');
  const env = { ...process.env, PAALOG_DATA_DIR: join(temp, 'data') };
  const paalog = (...args) =>
    execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

  console.log(paalog('doctor').trim());
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const client = `await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST',
    body: JSON.stringify({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'Hello' }] }) })
    .then((response) => response.text()); process.exit(3);`;
  const code = await new Promise((resolve) =>
    spawn(
      process.execPath,
      [
        cli,
        ...['run', '--no-open', '--provider', 'anthropic'],
        ...['--upstream', `http://127.0.0.1:${upstream.address().port}`],
        ...['--', process.execPath, '--input-type=module', '-e', client],
      ],
      { env, stdio: ['ignore', 'inherit', 'ignore'] },
    ).on('exit', resolve),
  );
  check(code === 3, `run should pass on the exit code, got ${code}`);
  const { items } = JSON.parse(paalog('sessions', 'list', '--json'));
  check(items.length === 1 && items[0].title === 'Hello', 'The request was not recorded');
  check(items[0].tokens?.input === 3, 'Usage was not recorded');
  console.log(
    `ok  ${packed.filename}: ${files.length} files, ${Math.round(packed.size / 1024)} KB`,
  );
} finally {
  upstream.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
