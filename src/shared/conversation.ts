/**
 * Turns retained request/response bodies into a readable conversation.
 * Pure functions with no Node or DOM imports: the server, the analyzer and the tests share them.
 * Unknown shapes are kept visible as `other` parts and never throw.
 */
export type PartKind = 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'image' | 'other';
export type Part = {
  kind: PartKind;
  text: string;
  name?: string;
  callId?: string | null;
  isError?: boolean;
};
export type Turn = { role: string; parts: Part[] };
export type ToolDefinition = { name: string; description: string; bytes: number };
export type RequestView = {
  model: string | null;
  system: string | null;
  tools: ToolDefinition[];
  turns: Turn[];
  settings: Record<string, string>;
  previousResponseId: string | null;
};
export type ResponseView = {
  parts: Part[];
  stopReason: string | null;
  error: string | null;
  malformed: boolean;
};

type Json = any;

export function parseJson(value: string): Json {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Splits a server-sent event stream into data payloads (LF/CRLF, multi-line data, no final newline). */
export function sseData(body: string): string[] {
  const events: string[] = [];
  let data: string[] = [];
  for (const line of body.split(/\r\n|\n|\r/)) {
    if (line === '') {
      if (data.length) events.push(data.join('\n'));
      data = [];
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length) events.push(data.join('\n'));
  return events.filter((event) => event.trim() && event.trim() !== '[DONE]');
}

const list = (value: unknown): Json[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const show = (value: unknown): string =>
  typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2);

/** Tool arguments arrive as JSON text or objects; both render the same way. */
function args(value: unknown): string {
  if (typeof value !== 'string') return show(value ?? {});
  const parsed = parseJson(value);
  return parsed && typeof parsed === 'object' ? JSON.stringify(parsed, null, 2) : value;
}

function contentParts(content: unknown): Part[] {
  if (typeof content === 'string') return content ? [{ kind: 'text', text: content }] : [];
  return list(content).map(contentPart);
}

function flatten(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return show(content);
  return contentParts(content)
    .map((part) => part.text)
    .join('\n');
}

function contentPart(block: Json): Part {
  if (typeof block === 'string') return { kind: 'text', text: block };
  switch (block?.type) {
    case 'text':
    case 'input_text':
    case 'output_text':
      return { kind: 'text', text: show(block.text) };
    case 'refusal':
      return { kind: 'text', text: show(block.refusal) };
    case 'thinking':
      return { kind: 'thinking', text: str(block.thinking) || 'Reasoning text was not included' };
    case 'redacted_thinking':
      return { kind: 'thinking', text: 'Encrypted by the provider' };
    case 'tool_use':
    case 'server_tool_use':
    case 'mcp_tool_use':
      return {
        kind: 'tool_call',
        name: str(block.name) ?? 'unknown tool',
        callId: str(block.id),
        text: args(block.input),
      };
    case 'image':
    case 'image_url':
    case 'input_image':
      return { kind: 'image', text: 'Image' };
    case 'document':
    case 'file':
    case 'input_file':
      return { kind: 'image', text: `File${block.title ? `: ${show(block.title)}` : ''}` };
  }
  if (typeof block?.type === 'string' && block.type.endsWith('tool_result'))
    return {
      kind: 'tool_result',
      callId: str(block.tool_use_id),
      text: flatten(block.content),
      isError: block.is_error === true,
    };
  return { kind: 'other', name: str(block?.type) ?? 'unknown', text: show(block) };
}

function chatMessageParts(message: Json): Part[] {
  const parts: Part[] = [];
  const reasoning = str(message?.reasoning_content) ?? str(message?.reasoning);
  if (reasoning) parts.push({ kind: 'thinking', text: reasoning });
  parts.push(...contentParts(message?.content));
  if (str(message?.refusal)) parts.push({ kind: 'text', text: message.refusal });
  for (const call of list(message?.tool_calls))
    parts.push({
      kind: 'tool_call',
      name: str(call?.function?.name) ?? str(call?.custom?.name) ?? 'unknown tool',
      callId: str(call?.id),
      text: args(call?.function?.arguments ?? call?.custom?.input),
    });
  return parts;
}

function responsesItem(item: Json): Turn {
  switch (item?.type) {
    case 'function_call':
    case 'custom_tool_call':
      return {
        role: 'assistant',
        parts: [
          {
            kind: 'tool_call',
            name: str(item.name) ?? 'unknown tool',
            callId: str(item.call_id) ?? str(item.id),
            text: args(item.arguments ?? item.input),
          },
        ],
      };
    case 'function_call_output':
    case 'custom_tool_call_output':
      return {
        role: 'tool',
        parts: [{ kind: 'tool_result', callId: str(item.call_id), text: flatten(item.output) }],
      };
    case 'reasoning': {
      const summary = list(item.summary)
        .map((part) => show(part?.text))
        .join('\n');
      return {
        role: 'assistant',
        parts: [{ kind: 'thinking', text: summary || 'Reasoning text was not included' }],
      };
    }
  }
  if (item?.type === 'message' || item?.role)
    return { role: str(item.role) ?? 'assistant', parts: contentParts(item.content) };
  return {
    role: 'assistant',
    parts: [{ kind: 'other', name: str(item?.type) ?? 'unknown', text: show(item) }],
  };
}

const SETTINGS = [
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'temperature',
  'top_p',
  'stream',
  'tool_choice',
  'thinking',
  'output_config',
  'reasoning',
  'reasoning_effort',
  'response_format',
  'service_tier',
];

/** Null when the body cannot be read. */
export function parseRequest(protocol: string, body: string): RequestView | null {
  try {
    return readRequest(protocol, body);
  } catch {
    return null;
  }
}

function readRequest(protocol: string, body: string): RequestView | null {
  const value = parseJson(body);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const view: RequestView = {
    model: str(value.model),
    system: null,
    tools: list(value.tools).map((tool) => {
      const inner = tool?.function ?? tool;
      return {
        name: str(inner?.name) ?? str(tool?.type) ?? 'unnamed',
        description: str(inner?.description) ?? '',
        bytes: JSON.stringify(tool ?? null).length,
      };
    }),
    turns: [],
    settings: Object.fromEntries(
      SETTINGS.filter((key) => value[key] !== undefined && value[key] !== null).map((key) => [
        key,
        typeof value[key] === 'object' ? JSON.stringify(value[key]) : String(value[key]),
      ]),
    ),
    previousResponseId: str(value.previous_response_id),
  };
  const system: string[] = [];
  if (protocol === 'openai-responses') {
    if (str(value.instructions)) system.push(value.instructions);
    const items =
      typeof value.input === 'string'
        ? [{ role: 'user', content: value.input }]
        : list(value.input);
    for (const item of items) {
      const turn = responsesItem(item);
      if (turn.role === 'system' || turn.role === 'developer')
        system.push(turn.parts.map((part) => part.text).join('\n'));
      else pushTurn(view.turns, turn);
    }
  } else {
    if (value.system !== undefined) system.push(flatten(value.system));
    for (const message of list(value.messages)) {
      const role = str(message?.role) ?? 'unknown';
      if (role === 'system' || role === 'developer') system.push(flatten(message.content));
      else if (role === 'tool')
        view.turns.push({
          role,
          parts: [
            {
              kind: 'tool_result',
              callId: str(message.tool_call_id),
              text: flatten(message.content),
            },
          ],
        });
      else view.turns.push({ role, parts: chatMessageParts(message) });
    }
  }
  view.system = system.filter(Boolean).join('\n\n') || null;
  return view;
}

/** Responses API items are flat; adjacent assistant items belong to one turn. */
function pushTurn(turns: Turn[], turn: Turn): void {
  const last = turns.at(-1);
  if (last && last.role === 'assistant' && turn.role === 'assistant')
    last.parts.push(...turn.parts);
  else turns.push(turn);
}

export function errorMessage(value: Json): string | null {
  const error = value?.error;
  if (!error) return null;
  return typeof error === 'string' ? error : (str(error.message) ?? show(error));
}

/** Null when the body cannot be read. Providers add shapes faster than clients learn them. */
export function parseResponse(
  protocol: string,
  contentType: string,
  body: string,
): ResponseView | null {
  try {
    return readResponse(protocol, contentType, body);
  } catch {
    return null;
  }
}

function readResponse(protocol: string, contentType: string, body: string): ResponseView | null {
  if (contentType.includes('event-stream') || /^\s*(event|data):/.test(body))
    return parseStream(protocol, body);
  const value = parseJson(body);
  if (!value || typeof value !== 'object') return null;
  return {
    ...parseFinal(protocol, value),
    error: errorMessage(value),
    malformed: false,
  };
}

function parseFinal(protocol: string, value: Json): { parts: Part[]; stopReason: string | null } {
  if (protocol === 'anthropic-messages')
    return { parts: contentParts(value.content), stopReason: str(value.stop_reason) };
  if (protocol === 'openai-chat')
    return {
      parts: list(value.choices).flatMap((choice) => chatMessageParts(choice?.message)),
      stopReason: str(value.choices?.[0]?.finish_reason),
    };
  if (protocol === 'openai-responses')
    return {
      parts: list(value.output).flatMap((item) => responsesItem(item).parts),
      stopReason: str(value.incomplete_details?.reason) ?? str(value.status),
    };
  return { parts: [], stopReason: null };
}

function parseStream(protocol: string, body: string): ResponseView {
  const view: ResponseView = { parts: [], stopReason: null, error: null, malformed: false };
  const events: Json[] = [];
  for (const raw of sseData(body)) {
    const value = parseJson(raw);
    if (!value || typeof value !== 'object') view.malformed = true;
    else events.push(value);
  }
  for (const event of events)
    view.error ??= errorMessage(event) ?? errorMessage(event.response) ?? null;

  if (protocol === 'anthropic-messages') {
    const blocks = new Map<number, { block: Json; json: string }>();
    for (const event of events) {
      if (event.type === 'content_block_start')
        blocks.set(event.index, { block: { ...event.content_block }, json: '' });
      else if (event.type === 'content_block_delta') {
        const entry = blocks.get(event.index) ?? { block: { type: 'text', text: '' }, json: '' };
        blocks.set(event.index, entry);
        const delta = event.delta ?? {};
        if (delta.type === 'text_delta') entry.block.text = (entry.block.text ?? '') + delta.text;
        else if (delta.type === 'thinking_delta')
          entry.block.thinking = (entry.block.thinking ?? '') + delta.thinking;
        else if (delta.type === 'input_json_delta') entry.json += delta.partial_json ?? '';
      } else if (event.type === 'message_delta')
        view.stopReason = str(event.delta?.stop_reason) ?? view.stopReason;
    }
    view.parts = [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, { block, json }]) => {
        const part = contentPart(block);
        return json && part.kind === 'tool_call' ? { ...part, text: args(json) } : part;
      });
  } else if (protocol === 'openai-chat') {
    const choices = new Map<number, Json>();
    for (const event of events)
      for (const choice of list(event.choices)) {
        const index = choice?.index ?? 0;
        const message = choices.get(index) ?? { content: '', reasoning_content: '', calls: [] };
        choices.set(index, message);
        const delta = choice?.delta ?? {};
        if (typeof delta.content === 'string') message.content += delta.content;
        message.reasoning_content += str(delta.reasoning_content) ?? str(delta.reasoning) ?? '';
        for (const call of list(delta.tool_calls)) {
          if (!call) continue;
          const slot = (message.calls[call.index ?? 0] ??= {
            id: null,
            function: { name: '', arguments: '' },
          });
          slot.id ??= call.id ?? null;
          slot.function.name += call.function?.name ?? '';
          slot.function.arguments += call.function?.arguments ?? '';
        }
        view.stopReason ??= str(choice?.finish_reason);
      }
    view.parts = [...choices.values()].flatMap((message) =>
      chatMessageParts({ ...message, tool_calls: message.calls.filter(Boolean) }),
    );
  } else if (protocol === 'openai-responses') {
    const final = events.findLast((event) => Array.isArray(event.response?.output))?.response;
    if (final?.output.length) view.parts = parseFinal(protocol, final).parts;
    else {
      // Interrupted streams never send the final object, so rebuild from what arrived.
      const items = new Map<unknown, Json>();
      for (const event of events)
        if (/^response\.output_item\.(added|done)$/.test(event.type ?? ''))
          items.set(event.output_index ?? 0, event.item);
      view.parts = [...items.values()].flatMap((item) => responsesItem(item).parts);
      const text = events
        .filter((event) => event.type === 'response.output_text.delta')
        .map((event) => show(event.delta))
        .join('');
      if (text && !view.parts.some((part) => part.kind === 'text' && part.text))
        view.parts.push({ kind: 'text', text });
    }
    view.stopReason = final ? parseFinal(protocol, final).stopReason : null;
  }
  return view;
}

/** One line describing what a response did, for request lists. */
export function summarize(view: ResponseView | null): string | null {
  if (!view) return null;
  if (view.error) return clip(view.error, 160);
  const names = view.parts.filter((part) => part.kind === 'tool_call').map((part) => part.name);
  if (names.length) {
    const counts = new Map<string, number>();
    for (const name of names) counts.set(name!, (counts.get(name!) ?? 0) + 1);
    return clip(
      `Called ${[...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ')}`,
      160,
    );
  }
  const text = view.parts.find((part) => part.kind === 'text' && part.text.trim());
  return text ? clip(text.text, 160) : null;
}

/**
 * Separates blocks that clients put in front of a prompt, such as <system-reminder> and
 * <environment_context>, from what the person typed. Those names contain a dash or underscore,
 * which keeps pasted HTML out of it.
 */
export function splitInjected(text: string): { injected: string[]; rest: string } {
  const injected: string[] = [];
  let rest = text;
  for (;;) {
    const open = /^\s*<([a-z]+[-_][a-z_-]{1,40})>/i.exec(rest);
    const close = open ? `</${open[1]}>` : '';
    const end = open ? rest.indexOf(close, open[0].length) : -1;
    if (end < 0) return { injected, rest };
    injected.push(rest.slice(0, end + close.length).trim());
    rest = rest.slice(end + close.length).trimStart();
  }
}

/**
 * What the person asked for. Clients put instructions and worked examples ahead of the prompt, so
 * this reads the newest user message from its end.
 */
export function latestPrompt(view: RequestView | null): string | null {
  for (const turn of (view?.turns ?? []).toReversed())
    if (turn.role === 'user')
      for (const part of turn.parts.toReversed()) {
        const text = part.kind === 'text' ? splitInjected(part.text).rest.trim() : '';
        // Some clients append their own instructions after a blank line.
        const [opening] = text.split(/\n\s*\n/);
        if (opening && !opening.startsWith('<'))
          return clip(opening.replace(/^"([^"]+)"$/, '$1'), 80);
      }
  return null;
}

const SEARCH_CHARS = 20_000;

/** What a request added and got back, for search. Leaves out the history every request repeats. */
export function searchText(request: RequestView | null, response: ResponseView | null): string {
  const turns = request?.turns ?? [];
  const added = turns.slice(turns.findLastIndex((turn) => turn.role === 'assistant') + 1);
  const read = (parts: Part[]) =>
    clip(
      parts.map((part) => `${part.name ?? ''} ${splitInjected(part.text).rest}`).join(' '),
      SEARCH_CHARS,
    );
  return `${read(added.flatMap((turn) => turn.parts))}\n${read(response?.parts ?? [])}`.trim();
}

export function clip(text: string, length: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > length ? `${flat.slice(0, length - 1).trimEnd()}…` : flat;
}

/** How many leading turns two requests have in common. */
export function sharedTurns(before: Turn[], after: Turn[]): number {
  let shared = 0;
  while (
    shared < before.length &&
    shared < after.length &&
    JSON.stringify(before[shared]) === JSON.stringify(after[shared])
  )
    shared += 1;
  return shared;
}
