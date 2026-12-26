// Drives the built dashboard in headless Chromium: the demo, then a live capture.
// Set CHROME_PATH if the browser is not on PATH. Contacts nothing outside this machine.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const TOKEN = 'browser-test-token';
const temp = mkdtempSync(join(tmpdir(), 'paalog-browser-'));
const children = [];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok  ${message}`);
}

async function until(probe, message, timeout = 8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await Promise.resolve()
      .then(probe)
      .catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
    await delay(40);
  }
}

function findBrowser() {
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  const candidates = [
    process.env.CHROME_PATH,
    ...(process.env.PATH ?? '').split(delimiter).flatMap((dir) => names.map((n) => join(dir, n))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error('No Chrome or Chromium found. Set CHROME_PATH.');
  return found;
}

/** Starts the CLI and resolves with its dashboard and client addresses. */
async function paalog(...args) {
  const child = spawn(process.execPath, ['dist/server/server/cli.js', ...args, '--no-open'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PAALOG_DATA_DIR: temp, PAALOG_BOOTSTRAP_TOKEN: TOKEN },
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  await until(() => output.includes('Press Ctrl+C'), `paalog ${args[0]} starting`, 20_000);
  return {
    link: /Dashboard\s+(\S+)/.exec(output)[1],
    client: /Client URL\s+(\S+)/.exec(output)?.[1],
  };
}

async function openTab(debugPort) {
  const target = await (
    await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })
  ).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const waiting = new Map();
  const problems = [];
  let id = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) waiting.get(message.id)?.(message);
    else if (message.method === 'Runtime.exceptionThrown')
      problems.push(message.params.exceptionDetails.exception?.description);
    else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error')
      problems.push(message.params.entry.text);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, ({ error, result }) =>
        error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result),
      );
      socket.send(JSON.stringify({ id, method, params }));
    });
  for (const domain of ['Page', 'Runtime', 'Log']) await send(`${domain}.enable`);
  const run = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
    return result.value;
  };
  return {
    send,
    run,
    problems,
    open: (url) => send('Page.navigate', { url }),
    shows: (text) =>
      until(
        () => run(`document.body.innerText.includes(${JSON.stringify(text)})`),
        `page showing "${text}"`,
      ),
    /** Clicks the visible control named `text`, or else the first whose name contains it. */
    click: (text) =>
      until(
        () =>
          run(`(() => {
            const name = (el) => (el.innerText || el.getAttribute('aria-label') || '').trim();
            const scope = document.querySelector('dialog[open]') ?? document;
            const usable = [...scope.querySelectorAll('a, button, input, label')].filter(
              (el) => el.checkVisibility() && !el.disabled);
            const text = ${JSON.stringify(text)};
            const found = usable.find((el) => name(el) === text) ?? usable.find((el) => name(el).includes(text));
            found?.click();
            return Boolean(found);
          })()`),
        `control "${text}"`,
      ),
    key: async (key) => {
      const windowsVirtualKeyCode = { Escape: 27, ArrowDown: 40, ArrowLeft: 37, Enter: 13 }[key];
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
    },
  };
}

const upstream = createServer((req, res) => {
  req.resume().on('end', async () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Streamed <b>answer</b>' },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    ];
    for (const event of events) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      await delay(20);
    }
    res.end();
  });
});

async function demo(debugPort) {
  const { link } = await paalog('demo');
  const base = new URL(link).origin;
  const tab = await openTab(debugPort);

  await tab.open(`${base}/`);
  await tab.shows('This tab is locked');
  tab.problems.length = 0; // The browser logs the expected 401.
  await tab.open('about:blank');
  await tab.open(link);
  await tab.shows('Estimated cost');
  check((await tab.run('location.hash')) === '#/', 'The link unlocks the tab and hides its token');
  const columns = () => tab.run(`document.querySelectorAll('.activity .plot path').length`);
  await until(async () => (await columns()) > 10, 'the activity chart');
  const hero = () => tab.run(`document.querySelector('.hero').innerText`);
  const month = await hero();
  await tab.click('7 days');
  await until(async () => (await hero()) !== month, 'the period changing the total');
  await tab.click('30 days');
  await until(async () => (await hero()) === month, 'the period changing back');
  const cursor = `document.querySelector('.recorder-cursor')`;
  await tab.run(`${cursor}.focus()`);
  await tab.key('ArrowLeft');
  await until(async () => (await hero()) !== month, 'the cursor reading one day');
  const counted = await tab.run(`document.querySelector('.reading').innerText`);
  await tab.key('Enter');
  await until(
    () => tab.run(`document.querySelector('.list-total b')?.innerText.startsWith('${counted} ')`),
    'a day opening the sessions it counted',
  );
  await tab.run(`location.hash = '/'`);
  await until(async () => (await columns()) > 10, 'the chart again');
  check(true, 'The recording reads one day at a time and opens it');
  const paint = () =>
    tab.run(
      `['.sidebar', '.readout-panel', 'html'].map((part) => getComputedStyle(document.querySelector(part)).backgroundColor).join()`,
    );
  const [themed, theme] = [await paint(), await tab.run('document.documentElement.dataset.theme')];
  await tab.click(theme === 'light' ? 'Dark theme' : 'Light theme');
  const other = (await paint()).split('rgb').slice(1);
  check(
    themed
      .split('rgb')
      .slice(1)
      .every((color, index) => color !== other[index]),
    'The theme button changes the sidebar along with the page',
  );
  await tab.click(theme === 'light' ? 'Light theme' : 'Dark theme');
  await tab.click('Find a session');
  await until(() => tab.run(`document.querySelectorAll('.finder li').length > 1`), 'the finder');
  await tab.send('Input.insertText', { text: 'nightly' });
  // Enter straight after typing, before the results are in.
  await tab.run(`document.querySelector('.finder form').requestSubmit()`);
  await until(
    () =>
      tab.run(
        `!document.querySelector('.finder') && location.hash.startsWith('#/sessions/') && document.querySelector('main h1')?.innerText === 'Nightly changelog'`,
      ),
    'the session that matches what was typed',
  );
  await tab.run(`location.hash = '/'`);
  await until(async () => (await columns()) > 10, 'the chart after searching');
  check(true, 'The finder opens a session from any page');
  const group = `[...document.querySelectorAll('.attention li')].find((li) => li.innerText.includes('Same tool call repeated'))`;
  const promised = Number.parseInt(await tab.run(`${group}.querySelector('.number').innerText`));
  await tab.run(`${group}.querySelector('a').click()`);
  await until(
    () => tab.run(`document.querySelector('.list-total b')?.innerText.startsWith('${promised} ')`),
    'a finding opening as many sessions as it counted',
  );
  check(true, 'The overview totals follow the period and lead to the sessions behind them');
  await tab.click('Clear filters');
  const rows = () => tab.run(`document.querySelectorAll('.sessions tbody tr').length`);
  await until(async () => (await rows()) === 50, 'the first page of sessions');
  await tab.click('Show more');
  await until(async () => (await rows()) > 50, 'more sessions');
  await tab.run(`location.hash = '/sessions'`);

  await tab.run(`(() => {
    const select = document.querySelector('.filters select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'failed');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(async () => (await rows()) === 1, 'the status filter');
  await tab.run(`(() => {
    const select = document.querySelector('.filters select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, '');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(async () => (await rows()) === 50, 'the filter clearing');
  await tab.run(`document.querySelector('.search input').focus()`);
  await tab.send('Input.insertText', { text: 'small model' });
  await until(async () => (await rows()) === 1, 'search');
  check(true, 'Filter and search narrow the list');

  await tab.run(`document.querySelector('.sessions .name a').click()`);
  await tab.shows('What happened');
  await tab.shows('Find the cause and fix it');
  await tab.shows('all 12 tests pass');
  // The timeline draws once it has measured its width.
  await until(
    () => tab.run(`document.querySelectorAll('.flight .mark').length === 8`),
    'the timeline drawing every request',
  );
  check(true, 'The summary tells the story and draws every request');
  await tab.click('Requests 8');
  await tab.shows('Request 1');
  await tab.run(`document.querySelector('.requests button').focus()`);
  const entries = await tab.run('history.length');
  for (let step = 0; step < 6; step++) await tab.key('ArrowDown');
  await tab.shows('Request 7');
  check((await tab.run('history.length')) === entries, 'Arrow keys leave no trail for Back');
  await tab.shows('New in this request');
  check(true, 'Arrow keys move through requests');
  await tab.click('Findings 4');
  await tab.shows('What to try');
  await tab.shows('with the same arguments');
  const opened = () => tab.run(`document.querySelector('.report h2')?.innerText`);
  check(
    (await tab.run(`document.querySelectorAll('.found li').length`)) === 4 &&
      !(await tab.run(`document.querySelector('.clear').innerText.includes('Large tool result')`)),
    'Checks that found something are not listed as fine',
  );
  await tab.click('1 tool call returned an error');
  await until(async () => (await opened()) === '1 tool call returned an error', 'the finding');
  check(true, 'Picking a finding shows its report');
  await tab.click('read_file called 3 times');
  await until(async () => (await opened())?.includes('same arguments'), 'the repeated call');
  await tab.click('#4');
  await tab.shows('Request 4');
  check(true, 'Finding evidence opens the request it names');
  await tab.click('Tool calls 7');
  await tab.shows('Every call, in order');
  await tab.click('edit_file');
  await until(() => tab.run(`document.querySelectorAll('.tools .fold').length === 2`), 'one tool');
  await tab.click('Errors, 1');
  await until(() => tab.run(`document.querySelectorAll('.tools .fold').length === 1`), 'errors');
  check(true, 'Tool calls narrow to one tool and to its errors');
  await tab.click('Notes 2');
  await tab.run(`location.hash += '/4'`);
  await until(() => tab.run(`document.querySelector('.composer select').value === '4'`), 'a pin');
  await tab.run(`document.querySelector('#note').focus()`);
  await tab.send('Input.insertText', { text: 'Reads one file three times' });
  await tab.click('Save note');
  await until(() => tab.run(`document.querySelectorAll('.log > li').length === 3`), 'a saved note');
  check(
    await tab.run(
      `document.querySelector('.log > li:last-child .request-link').innerText === '#4'`,
    ),
    'Notes are saved with the request they are about',
  );

  await tab.click('Edit');
  await tab.shows('Edit session');
  await tab.run(`document.querySelector('dialog input[name=outcome]').focus()`);
  await tab.send('Input.insertText', { text: 'Half typed' });
  await tab.key('Escape');
  await tab.shows('Discard your changes?');
  await tab.click('Discard');
  await until(() => tab.run(`!document.querySelector('dialog')`), 'the edit dialog closing');
  check(true, 'Escape asks before losing an edit');

  await tab.run(
    `[...document.querySelectorAll('button')].find((b) => b.innerText === 'Export').focus()`,
  );
  await tab.run('document.activeElement.click()');
  await tab.shows('Everything');
  await tab.key('Escape');
  await until(() => tab.run(`!document.querySelector('dialog')`), 'the export dialog closing');
  check(
    (await tab.run('document.activeElement.innerText')) === 'Export',
    'Closing a dialog returns the focus',
  );

  await tab.click('Export');
  await tab.shows('Save report');
  await tab.click('PaaLog file');
  await tab.shows('Save file');
  await tab.click('Everything');
  const exportable = () =>
    tab.run(`[...document.querySelectorAll('dialog footer button')].every((b) => !b.disabled)`);
  await until(async () => !(await exportable()), 'the export acknowledgement');
  await tab.click('I will check the file');
  await until(exportable, 'exports after acknowledging');
  check(true, 'Exporting content needs an acknowledgement');
  await tab.key('Escape');
  await until(() => tab.run(`!document.querySelector('dialog')`), 'Escape closing the dialog');

  await tab.click('Connect');
  await tab.shows('Run your client through PaaLog');
  await tab.click('Timings and sizes only');
  await tab.shows('--capture metadata');
  check(true, 'Connect builds the command');

  const ids = await tab.run(
    `fetch('/api/v1/sessions').then((r) => r.json()).then((r) => r.items.map((s) => s.id))`,
  );
  await tab.click('Compare');
  await tab.shows('Likely pairs');
  await tab.click('Both tagged date-fix');
  await tab.shows('Compared with the first');
  await until(
    () => tab.run(`document.querySelectorAll('.plot polyline').length === 2`),
    'two lines',
  );
  const verdict = () => tab.run(`document.querySelector('.verdict')?.innerText`);
  const before = await verdict();
  await tab.click('Swap');
  await until(async () => (await verdict()) && (await verdict()) !== before, 'the swap');
  check(true, 'Comparing finds likely pairs, explains the difference and swaps');

  const demoId = (name) =>
    tab.run(
      `fetch('/api/v1/sessions?q=${encodeURIComponent(name)}').then((r) => r.json()).then((r) => r.items[0].id)`,
    );
  const draft = await demoId('Release notes draft');
  await tab.run(`location.hash = '/sessions/${ids[1]}/endpoints'`);
  await until(
    () => tab.run(`document.querySelector('.wiring')?.innerText.includes('203.0.113.24:443')`),
    'the route of the latest request',
  );
  await tab.run(`document.querySelector('.traffic li:last-child > button').click()`);
  await until(
    () => tab.run(`document.querySelector('.hop')?.innerText.includes('New, ready in 84 ms')`),
    'how the first request connected',
  );
  check(true, 'The endpoints tab shows the route, the address and the connection of a request');
  const clean = await tab.run(`(async () => {
    const get = (path) => fetch('/api/v1/sessions' + path).then((r) => r.json());
    for (const { id } of (await get('?limit=100')).items)
      if (!(await get('/' + id + '/diagnostics')).items.length) return id;
  })()`);
  await tab.run(`location.hash = '/sessions/${clean}/findings'`);
  await until(
    () => tab.run(`document.querySelector('.report h2')?.innerText === 'Nothing stood out'`),
    'a session where every check is clear',
  );
  check(true, 'A session without findings shows what was checked');
  const routes = [
    '/',
    '/connect',
    `/sessions/${ids[1]}`,
    `/sessions/${ids[1]}/requests/3`,
    `/sessions/${ids[1]}/findings`,
    `/sessions/${ids[1]}/tools`,
    `/sessions/${ids[1]}/endpoints/1`,
    `/sessions/${draft}/endpoints`,
    `/sessions/${ids[1]}/notes/3`,
    `/sessions/${draft}/findings`,
    `/sessions/${clean}/findings`,
    `/sessions/${draft}`,
    `/compare/${ids[0]}/${ids[1]}`,
    '/compare',
    '/sessions',
    `/sessions/${ids[2]}`,
  ];
  for (const width of [360, 768, 1440]) {
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 800,
      deviceScaleFactor: 1,
      mobile: width < 700,
    });
    for (const route of routes) {
      await tab.run(`location.hash = ${JSON.stringify(route)}`);
      await until(() => tab.run(`Boolean(document.querySelector('main h1'))`), route);
      await delay(150);
      const wide = await tab.run(`(() => {
        if (document.documentElement.scrollWidth <= innerWidth) return '';
        return [...document.querySelectorAll('main *')].filter(
          (el) => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 3).map((el) => el.outerHTML.slice(0, 90)).join(' | ') || 'page';
      })()`);
      if (wide) throw new Error(`${route} overflows at ${width}px: ${wide}`);
      const unnamed =
        await tab.run(`[...document.querySelectorAll('a, button, input, select, textarea')]
        .filter((el) => !(el.innerText || '').trim() && !el.getAttribute('aria-label') && !el.labels?.length)
        .map((el) => el.outerHTML.slice(0, 90)).join(' | ')`);
      if (unnamed) throw new Error(`${route} has unnamed controls: ${unnamed}`);
    }
  }
  check(true, 'Every page fits 360, 768 and 1440 px, with every control named');

  await tab.run(`location.hash = '/sessions?sort=size'`);
  await tab.shows('on this computer');
  await tab.shows('Largest');
  check(true, 'The list shows how much space recordings take');

  await tab.run(`location.hash = '/sessions?q=draft'`);
  await tab.shows('Clear filters');
  await tab.run(`location.hash = '/sessions/${draft}'`);
  await tab.shows('Release notes draft');
  await tab.click('Delete session');
  await tab.shows('This cannot be undone');
  await tab.click('Delete session');
  await tab.shows('No sessions match');
  check((await tab.run('location.hash')) === '#/sessions?q=draft', 'The list keeps its search');
  await tab.run(`location.hash = '/sessions?q=draft&status=completed'`);
  await tab.shows('No session fits all of these');
  await tab.run(`document.querySelector('.dropped button').click()`);
  await until(
    () => tab.run(`location.hash === '#/sessions?status=completed'`),
    'only the search to go',
  );
  await tab.shows('Date fix');
  check(true, 'A search without results drops one filter at a time');
  check(true, 'Deleting asks first, then removes the session');

  const outside = await tab.run(`performance.getEntriesByType('resource').map((entry) => entry.name)
    .filter((name) => name.startsWith('http') && new URL(name).origin !== location.origin)`);
  check(!outside.length, 'The dashboard loads nothing from other hosts');
  check(!tab.problems.length, `No errors in the demo ${tab.problems.join('; ')}`.trim());
}

async function live(debugPort) {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const { link, client } = await paalog(
    ...['proxy', '--provider', 'anthropic'],
    ...['--upstream', `http://127.0.0.1:${upstream.address().port}`],
  );
  const tab = await openTab(debugPort);
  await tab.open(link);
  await tab.shows('Waiting for the first request');
  await tab.shows(client);
  await tab.run(`location.hash = '/'`);
  await tab.shows('What this page will show');
  await tab.shows(client);
  await tab.click('Open the session');
  await tab.shows('Waiting for the first request');
  await fetch(`${client}/v1/messages`, {
    method: 'POST',
    body: JSON.stringify({
      model: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'Stream something' }],
    }),
  }).then((response) => response.text());
  await tab.shows('Streamed <b>answer</b>');
  await tab.shows('Stream something');
  check(true, 'A live request appears without reloading, and recorded HTML stays text');
  check(!tab.problems.length, `No errors while live ${tab.problems.join('; ')}`.trim());
}

/** Connects a client from the page, with settings files that belong to this test. */
async function always(debugPort) {
  const home = join(temp, 'home');
  for (const folder of ['.claude', '.codex']) mkdirSync(join(home, folder), { recursive: true });
  const settings = join(home, '.claude', 'settings.json');
  const before = `{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:${upstream.address().port}"}}`;
  writeFileSync(settings, before);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    PAALOG_DATA_DIR: join(home, 'data'),
    PAALOG_BOOTSTRAP_TOKEN: TOKEN,
  };
  const command = (...args) => {
    const { stdout, stderr } = spawnSync(process.execPath, ['dist/server/server/cli.js', ...args], {
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    return stdout + stderr;
  };
  try {
    // Away from the usual port, which the PaaLog of whoever runs this may hold.
    const started = command('start', '--no-open', '--port', '14316');
    const link = /Dashboard\s+(\S+)/.exec(started)?.[1];
    if (!link) throw new Error(`paalog start said: ${started}`);
    const tab = await openTab(debugPort);
    await tab.open(link);
    await tab.shows('You see every change to your settings before it is made');
    await tab.click('Connect a client');
    await tab.shows('Not connected');
    const press = (label) =>
      tab.run(`document.querySelector('.inputs [aria-label="${label}"]').click()`);
    await press('Connect Claude Code');
    await tab.shows('adds this to');
    check(readFileSync(settings, 'utf8') === before, 'Connect shows the change before making it');
    await tab.click('Connect Claude Code');
    await tab.shows('Listening');
    const address = JSON.parse(readFileSync(settings, 'utf8')).env.ANTHROPIC_BASE_URL;
    const ask = (session, content) =>
      fetch(`${address}/v1/messages`, {
        method: 'POST',
        headers: { 'x-claude-code-session-id': session },
        body: JSON.stringify({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content }] }),
      }).then((response) => response.text());
    await Promise.all([ask('a', 'Fix the login page'), ask('b', 'Write the changelog')]);
    await tab.shows('Recording 2 sessions');
    await tab.shows('Fix the login page');
    await tab.shows('Write the changelog');
    check(true, 'Sessions of a connected client appear by themselves, side by side');
    await tab.click('Nothing for now');
    await tab.shows('Paused');
    await press('Disconnect Claude Code');
    await tab.shows('Claude Code is disconnected');
    check(readFileSync(settings, 'utf8') === before, 'Disconnect puts the settings back');
    const problems = [...tab.problems];
    command('connect', 'claude', '--yes');
    const connected = readFileSync(settings, 'utf8');
    const process = () => JSON.parse(readFileSync(join(home, 'data', 'service.json'), 'utf8')).pid;
    const first = process();
    const said = command('restart', '--no-open');
    // Commands block this process, which has yet to notice that its old connection closed.
    await new Promise((done) => setTimeout(done, 100));
    check(
      connected !== before &&
        readFileSync(settings, 'utf8') === connected &&
        process() !== first &&
        /Claude Code\s+connected/.test(said) &&
        (await ask('c', 'Still here')).length > 0,
      'Restart keeps clients connected',
    );
    check(
      command('stop').includes('paalog restart') && readFileSync(settings, 'utf8') === before,
      'Stop disconnects them and names restart',
    );
    check(command('restart', '--no-open').includes('PaaLog is on'), 'Restart also turns it on');
    check(!problems.length, `No errors while on ${problems.join('; ')}`.trim());
  } finally {
    command('stop');
  }
}

try {
  const browser = spawn(
    findBrowser(),
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${join(temp, 'chrome')}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  children.push(browser);
  let log = '';
  browser.stderr.on('data', (chunk) => (log += chunk));
  const debugPort = await until(
    () => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(log)?.[1],
    'Chromium starting',
    20_000,
  );
  // One after the other: both use the default ports.
  await demo(debugPort);
  await live(debugPort);
  await always(debugPort);
} catch (error) {
  console.error(`FAIL  ${error.message}`);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill();
  upstream.close();
  upstream.closeAllConnections();
  await delay(300);
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
