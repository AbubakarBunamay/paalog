import type { Network, Usage } from '../shared/contracts.js';
import { parseResponse, summarize } from '../shared/conversation.js';
import { analyzeSession } from './analysis.js';
import type { Storage } from './storage.js';

/**
 * Synthetic sessions for `paalog demo`. Bodies use real protocol shapes and go through the same
 * parser and rules as captured traffic, so nothing in the demo is hand-written UI state.
 */
type Step = {
  text?: string;
  calls?: Array<{ name: string; input: Record<string, unknown>; result: string; error?: boolean }>;
  firstMs: number;
  ms: number;
  /** Time the tools took before the next request. */
  gapMs?: number;
};

const TOOLS = [
  ['read_file', 'Read a file from the workspace', { path: { type: 'string' } }],
  ['edit_file', 'Replace text in a file', { path: { type: 'string' }, patch: { type: 'string' } }],
  ['run_tests', 'Run the test suite, optionally for one file', { path: { type: 'string' } }],
].map(([name, description, properties]) => ({
  name,
  description,
  input_schema: { type: 'object', properties },
}));

const SYSTEM =
  'You are a coding agent working in a TypeScript repository. Read code before you change it. Run the tests after every edit and stop once they pass.';
const PROMPT =
  'The invoice due date test fails for customers west of UTC. Find the cause and fix it';

const FAILURE = `FAIL  tests/due-date.test.ts
  dueDate > keeps the calendar day in America/Vancouver
    expected "2026-03-31" to be "2026-04-01"

Tests  1 failed, 11 passed`;
const SOURCE = `import { addDays } from './calendar';

export function dueDate(issued: string, terms: number): string {
  const date = new Date(issued);
  return addDays(date, terms).toLocaleDateString('en-CA');
}`;
const PATCH = `- return addDays(date, terms).toLocaleDateString('en-CA');
+ return addDays(date, terms).toISOString().slice(0, 10);`;
const PASS = 'PASS  tests/due-date.test.ts\n\nTests  12 passed';

/** A plausible oversized result: the whole log when only its tail mattered. */
const LONG_LOG = Array.from(
  { length: 420 },
  (_, line) =>
    `[${String(line).padStart(4, '0')}] vite:resolve ${(line % 7) + 1}ms src/invoices/module-${line % 60}.ts`,
).join('\n');

export function seedDemo(storage: Storage): string[] {
  // Reseeding on every start doubles as a reset and keeps the relative dates sensible.
  // All at once, because every removal rewrites the database.
  const old = storage.listSessions({ limit: 500 }).filter(({ source }) => source === 'demo');
  storage.pruneSessions(old.map(({ id }) => id));

  return [
    interrupted(storage),
    rateLimited(storage),
    agentRun(storage, {
      name: 'Date fix, small model',
      model: 'claude-haiku-5-5',
      minutesAgo: 26,
      tags: ['date-fix'],
      notes: [
        {
          note: 'It read the same file three times. Next time, ask it to keep notes on what it has already read.',
        },
        {
          at: 3,
          note: 'Guessed src/due_date.ts, but the file is src/due-date.ts. The edit failed and it went back to reading.',
        },
      ],
      steps: [
        {
          text: 'I will run the tests first.',
          calls: [{ name: 'run_tests', input: {}, result: `${LONG_LOG}\n\n${FAILURE}` }],
          firstMs: 420,
          ms: 900,
          gapMs: 6200,
        },
        {
          calls: [{ name: 'read_file', input: { path: 'src/due-date.ts' }, result: SOURCE }],
          firstMs: 610,
          ms: 1100,
          gapMs: 60,
        },
        {
          calls: [
            {
              name: 'edit_file',
              input: { path: 'src/due_date.ts', patch: PATCH },
              result: 'No such file: src/due_date.ts',
              error: true,
            },
          ],
          firstMs: 580,
          ms: 1400,
          gapMs: 40,
        },
        {
          calls: [{ name: 'read_file', input: { path: 'src/due-date.ts' }, result: SOURCE }],
          firstMs: 640,
          ms: 1000,
          gapMs: 60,
        },
        {
          calls: [{ name: 'read_file', input: { path: 'src/due-date.ts' }, result: SOURCE }],
          firstMs: 590,
          ms: 1050,
          gapMs: 60,
        },
        {
          calls: [
            {
              name: 'edit_file',
              input: { path: 'src/due-date.ts', patch: PATCH },
              result: 'Edited src/due-date.ts',
            },
          ],
          firstMs: 700,
          ms: 1500,
          gapMs: 50,
        },
        {
          calls: [{ name: 'run_tests', input: { path: 'tests/due-date.test.ts' }, result: PASS }],
          firstMs: 560,
          ms: 900,
          gapMs: 2100,
        },
        {
          text: 'Fixed. The due date was formatted in the local time zone, so it moved back a day west of UTC. It now uses the UTC date, and all 12 tests pass.',
          firstMs: 480,
          ms: 1600,
        },
      ],
    }),
    agentRun(storage, {
      name: 'Date fix, larger model',
      model: 'claude-opus-5-6',
      minutesAgo: 9,
      tags: ['date-fix'],
      outcome: 'Fixed on the first edit',
      steps: [
        {
          text: 'I will reproduce the failure with that one test file.',
          calls: [
            { name: 'run_tests', input: { path: 'tests/due-date.test.ts' }, result: FAILURE },
            { name: 'read_file', input: { path: 'src/due-date.ts' }, result: SOURCE },
          ],
          firstMs: 1300,
          ms: 3100,
          gapMs: 2300,
        },
        {
          text: 'The date is formatted in the local time zone, which moves it back a day west of UTC.',
          calls: [
            {
              name: 'edit_file',
              input: { path: 'src/due-date.ts', patch: PATCH },
              result: 'Edited src/due-date.ts',
            },
          ],
          firstMs: 1700,
          ms: 4200,
          gapMs: 50,
        },
        {
          calls: [{ name: 'run_tests', input: {}, result: PASS }],
          firstMs: 1100,
          ms: 1900,
          gapMs: 5900,
        },
        {
          text: 'The test passes, along with the other 11.\n\n`dueDate` built the right moment but formatted it with `toLocaleDateString`, which uses the machine time zone. West of UTC that is still the previous day. It now takes the calendar day from the UTC value.',
          firstMs: 1400,
          ms: 3600,
        },
      ],
    }),
  ].reverse();
}

/**
 * Two months of ordinary use, so the overview has something to show. Everything is drawn from a fixed
 * seed: the demo looks the same on every computer.
 */
export function seedHistory(storage: Storage): void {
  let seed = 20_261;
  const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
  const between = (low: number, high: number) => Math.round(low + random() * (high - low));
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  const today = new Date().setHours(0, 0, 0, 0);
  for (let day = 64; day >= 1; day--) {
    const weekday = new Date(today - day * 86_400_000).getDay();
    const runs = weekday === 0 || weekday === 6 ? between(0, 1) : between(1, 3);
    for (let run = 0; run < runs; run++) {
      const [prompt, file, answer] = pick(TASKS);
      const model = pick(HISTORY_MODELS);
      const scale = model.includes('opus') ? 1.7 : model.includes('haiku') ? 0.6 : 1;
      const steps: Step[] = Array.from({ length: between(3, 13) }, (_, index) => {
        const name = index === 0 ? 'read_file' : pick(['read_file', 'edit_file', 'run_tests']);
        const error = name !== 'read_file' && random() < 0.14;
        const firstMs = Math.round(between(500, 1500) * scale * (random() < 0.04 ? 6 : 1));
        return {
          calls: [
            {
              name,
              input:
                name === 'edit_file'
                  ? { path: file, patch: `${PATCH}\n// step ${index}` }
                  : { path: name === 'run_tests' ? `tests/${index}.test.ts` : file },
              result: error
                ? name === 'edit_file'
                  ? `No match for the patch in ${file}`
                  : FAILURE
                : name === 'read_file'
                  ? SOURCE.repeat(between(4, 60))
                  : name === 'edit_file'
                    ? `Edited ${file}`
                    : PASS,
              error,
            },
          ],
          firstMs,
          ms: firstMs + Math.round(between(600, 5200) * scale),
          gapMs: between(80, 7000),
        };
      });
      steps.push({ text: answer, firstMs: between(500, 1400), ms: between(1800, 5200) });
      const at = today - day * 86_400_000 + between(9 * 60, 18 * 60) * 60_000;
      agentRun(storage, {
        name: 'agent',
        title: true,
        prompt,
        model,
        minutesAgo: (Date.now() - at) / 60_000,
        tags: random() < 0.25 ? [pick(['refactor', 'bug', 'experiment'])] : [],
        steps,
      });
    }
  }
}

const HISTORY_MODELS = [
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
];
const TASKS: Array<[prompt: string, file: string, answer: string]> = [
  [
    'Add cursor pagination to the orders endpoint',
    'src/orders/list.ts',
    'The orders endpoint now takes a cursor and returns the next one. Existing calls without a cursor behave as before.',
  ],
  [
    'Why does checkout sometimes charge tax twice?',
    'src/checkout/tax.ts',
    'Tax was added once per shipment and again on the order total. It is now computed only on the total.',
  ],
  [
    'Move the email templates to the new layout',
    'src/email/layout.ts',
    'All nine templates use the new layout. I left the plain text versions as they were.',
  ],
  [
    'Speed up the customer search query',
    'src/customers/search.ts',
    'The query scanned the whole table because the index did not cover the sort. A new index brings it down to a few milliseconds.',
  ],
  [
    'Write tests for the refund calculation',
    'src/refunds/amount.ts',
    'I added 14 tests. One found a rounding error on partial refunds, which I fixed.',
  ],
  [
    'Replace the date library with the built-in Temporal API',
    'src/shared/calendar.ts',
    'Every call now uses Temporal, and the old library is gone from package.json.',
  ],
  [
    'Fix the flaky inventory sync test',
    'src/inventory/sync.ts',
    'The test depended on two timers firing in order. It now waits for the result instead.',
  ],
  [
    'Let admins export invoices as CSV',
    'src/invoices/export.ts',
    'Admins have an Export button that streams the file, so large ranges do not use much memory.',
  ],
];

/** Tokens a real client's own instructions take, which are too long to include in the samples. */
const CLIENT_TOKENS = 11_000;
const tokens = (value: unknown) => Math.round(JSON.stringify(value).length / 3.6);

function agentRun(
  storage: Storage,
  run: {
    name: string;
    model: string;
    minutesAgo: number;
    tags: string[];
    prompt?: string;
    /** Names the session after its prompt, as a recording does. */
    title?: boolean;
    outcome?: string;
    /** `at` is the number of the request a note is about. */
    notes?: Array<{ at?: number; note: string }>;
    steps: Step[];
  },
): string {
  let clock = Date.now() - run.minutesAgo * 60_000;
  const sessionId = storage.createSession({
    name: run.name,
    source: 'demo',
    provider: 'api.anthropic.com',
    captureMode: 'content',
    tags: run.tags,
    createdAt: new Date(clock).toISOString(),
  });
  const messages: unknown[] = [{ role: 'user', content: run.prompt ?? PROMPT }];
  let cached = 0;
  let callNumber = 0;
  run.steps.forEach((step, index) => {
    const request = {
      model: run.model,
      max_tokens: 16000,
      system: SYSTEM,
      tools: TOOLS,
      messages: [...messages],
    };
    const calls = (step.calls ?? []).map((call) => ({
      ...call,
      id: `toolu_demo_${sessionId.slice(4, 8)}_${++callNumber}`,
    }));
    const content = [
      ...(step.text ? [{ type: 'text', text: step.text }] : []),
      ...calls.map(({ id, name, input }) => ({ type: 'tool_use', id, name, input })),
    ];
    const prompt = CLIENT_TOKENS + tokens(request);
    const response = {
      type: 'message',
      role: 'assistant',
      model: run.model,
      content,
      stop_reason: calls.length ? 'tool_use' : 'end_turn',
    };
    record(storage, sessionId, {
      sequence: index + 1,
      route: '/v1/messages',
      protocol: 'anthropic-messages',
      request,
      response,
      status: 200,
      startedAt: clock,
      firstMs: step.firstMs,
      ms: step.ms,
      usage: {
        input: prompt,
        // Includes the thinking that a response bills for but does not show.
        output: tokens(content) + Math.round((step.ms - step.firstMs) * 0.07),
        cacheRead: cached,
        cacheWrite: prompt - cached,
        cacheWriteLong: 0,
      },
    });
    cached = prompt;
    clock += step.ms + (step.gapMs ?? 0);
    messages.push({ role: 'assistant', content });
    if (calls.length)
      messages.push({
        role: 'user',
        content: calls.map((call) => ({
          type: 'tool_result',
          tool_use_id: call.id,
          content: call.result,
          ...(call.error ? { is_error: true } : {}),
        })),
      });
  });
  if (run.title && run.prompt) storage.setSessionTitle(sessionId, run.prompt, run.name);
  if (run.outcome) storage.updateSession(sessionId, { outcome: run.outcome });
  const requests = run.notes ? storage.listRequests(sessionId) : [];
  for (const { at, note } of run.notes ?? [])
    storage.addAnnotation({ sessionId, note, requestId: at ? requests[at - 1].id : null });
  close(storage, sessionId, 'completed', clock);
  return sessionId;
}

function rateLimited(storage: Storage): string {
  let clock = Date.now() - 3 * 3_600_000;
  const sessionId = storage.createSession({
    name: 'Nightly changelog',
    source: 'demo',
    provider: 'api.openai.com',
    captureMode: 'content',
    createdAt: new Date(clock).toISOString(),
  });
  const request = {
    model: 'gpt-6.2-sol',
    messages: [
      { role: 'system', content: 'Summarize merged pull requests for a changelog.' },
      { role: 'user', content: 'Write the changelog entry for this week' },
    ],
  };
  for (let sequence = 1; sequence <= 4; sequence++) {
    record(storage, sessionId, {
      sequence,
      route: '/v1/chat/completions',
      protocol: 'openai-chat',
      request,
      response: {
        error: {
          type: 'rate_limit_exceeded',
          message: 'Rate limit reached for requests. Try again in 20s.',
        },
      },
      status: 429,
      startedAt: clock,
      firstMs: 140 + sequence * 15,
      ms: 160 + sequence * 15,
      usage: null,
    });
    clock += 1000 * 2 ** sequence;
  }
  close(storage, sessionId, 'failed', clock);
  return sessionId;
}

/** Metadata mode: no bodies, no title, no summaries. */
function interrupted(storage: Storage): string {
  const start = Date.now() - 26 * 3_600_000;
  const sessionId = storage.createSession({
    name: 'Release notes draft',
    source: 'demo',
    provider: 'api.anthropic.com',
    captureMode: 'metadata',
    createdAt: new Date(start).toISOString(),
  });
  storage.createRequest({
    sessionId,
    sequence: 1,
    method: 'POST',
    route: '/v1/messages',
    protocol: 'anthropic-messages',
    model: 'claude-sonnet-5-6',
    statusCode: 200,
    lifecycle: 'interrupted',
    startedAt: new Date(start).toISOString(),
    completedAt: new Date(start + 9400).toISOString(),
    timeToHeadersMs: 6050,
    firstContentMs: 6100,
    durationMs: 9400,
    requestBytes: 18_420,
    responseBytes: 2210,
    captureComplete: false,
    captureWarning: 'The client disconnected before the response finished.',
    usage: null,
    network: connection('api.anthropic.com', 1, 50_126),
  });
  close(storage, sessionId, 'interrupted', start + 9400);
  return sessionId;
}

/** One connection that later requests use again. The server addresses are reserved for examples. */
function connection(host: string, sequence: number, port: number): Network {
  const reused = sequence > 1;
  return {
    origin: `https://${host}`,
    client: `127.0.0.1:${port}`,
    listener: '127.0.0.1:4318',
    server: host === 'api.openai.com' ? '198.51.100.7:443' : '203.0.113.24:443',
    tls: 'TLSv1.3',
    reused,
    connectMs: reused ? null : 84,
  };
}

function record(
  storage: Storage,
  sessionId: string,
  input: {
    sequence: number;
    route: string;
    protocol: string;
    request: { model: string };
    response: unknown;
    status: number;
    startedAt: number;
    firstMs: number;
    ms: number;
    usage: Usage | null;
  },
): void {
  const sent = JSON.stringify(input.request);
  const received = JSON.stringify(input.response);
  const requestId = storage.createRequest({
    sessionId,
    sequence: input.sequence,
    method: 'POST',
    route: input.route,
    protocol: input.protocol,
    model: input.request.model,
    statusCode: input.status,
    lifecycle: input.status >= 400 ? 'failed' : 'completed',
    startedAt: new Date(input.startedAt).toISOString(),
    completedAt: new Date(input.startedAt + input.ms).toISOString(),
    timeToHeadersMs: input.firstMs - 20,
    firstContentMs: input.firstMs,
    durationMs: input.ms,
    requestBytes: sent.length,
    responseBytes: received.length,
    captureComplete: true,
    captureWarning: null,
    usage: input.usage,
    network: connection(
      input.protocol === 'openai-chat' ? 'api.openai.com' : 'api.anthropic.com',
      input.sequence,
      input.protocol === 'openai-chat' ? 52_944 : 53_318,
    ),
    summary: summarize(parseResponse(input.protocol, 'application/json', received)),
  });
  const base = { requestId, kind: 'json' };
  storage.addContent({
    ...base,
    direction: 'request',
    role: 'request',
    text: sent,
    bytes: sent.length,
  });
  storage.addContent({
    ...base,
    direction: 'response',
    role: 'assistant',
    text: received,
    bytes: received.length,
  });
}

function close(
  storage: Storage,
  sessionId: string,
  state: 'completed' | 'failed' | 'interrupted',
  endedAt: number,
): void {
  const { toolCalls, findings } = analyzeSession(
    storage.listRequests(sessionId),
    storage.listContent(sessionId),
  );
  storage.replaceToolCalls(sessionId, toolCalls);
  storage.indexText(sessionId);
  storage.replaceDiagnostics(sessionId, findings);
  storage.updateSessionState(sessionId, state, new Date(endedAt).toISOString());
}
