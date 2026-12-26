import type { Usage } from '../shared/contracts.js';
import {
  parseJson,
  parseRequest,
  parseResponse,
  sseData,
  type RequestView,
  type ResponseView,
} from '../shared/conversation.js';

export type Protocol = 'anthropic-messages' | 'openai-chat' | 'openai-responses' | 'unknown';

export function detectProtocol(route: string): Protocol {
  // Anchored so helper routes such as /messages/count_tokens are not read as model calls.
  if (/\/messages\/?$/.test(route)) return 'anthropic-messages';
  if (/\/chat\/completions\/?$/.test(route)) return 'openai-chat';
  if (/\/responses\/?$/.test(route)) return 'openai-responses';
  return 'unknown';
}

export function normalizeRequest(
  protocol: Protocol,
  body: string,
): { model: string | null; view: RequestView | null; warning: string | null } {
  if (protocol === 'unknown') return { model: null, view: null, warning: null };
  const view = parseRequest(protocol, body);
  return {
    model: view?.model ?? null,
    view,
    warning: view ? null : 'Request body could not be read.',
  };
}

export function normalizeResponse(
  protocol: Protocol,
  contentType: string,
  body: string,
): {
  /** The model that answered. A date can follow the name that the request used. */
  model: string | null;
  usage: Usage | null;
  text: string;
  toolCalls: number;
  view: ResponseView | null;
  warning: string | null;
} {
  if (protocol === 'unknown')
    return { model: null, usage: null, text: '', toolCalls: 0, view: null, warning: null };
  const view = parseResponse(protocol, contentType, body);
  if (!view)
    return {
      model: null,
      usage: null,
      text: '',
      toolCalls: 0,
      view: null,
      warning: 'Response body could not be read.',
    };
  const payloads = contentType.includes('text/event-stream')
    ? sseData(body).map(parseJson)
    : [parseJson(body)];
  return {
    model: extractModel(payloads),
    usage: extractUsage(protocol, payloads),
    text: view.parts
      .filter((part) => part.kind === 'text')
      .map((part) => part.text)
      .join(''),
    toolCalls: view.parts.filter((part) => part.kind === 'tool_call').length,
    view,
    warning: view.malformed ? 'One or more streamed events were malformed.' : null,
  };
}

function extractModel(payloads: any[]): string | null {
  for (const payload of payloads)
    for (const model of [payload?.message?.model, payload?.response?.model, payload?.model])
      if (typeof model === 'string' && model) return model;
  return null;
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

/**
 * Providers count cached prompt tokens differently: Anthropic reports them beside
 * `input_tokens`, OpenAI inside the prompt total. `input` is always the whole prompt here.
 */
function extractUsage(protocol: Protocol, payloads: any[]): Usage | null {
  const merged: Record<string, any> = {};
  for (const payload of payloads)
    for (const usage of [payload?.message?.usage, payload?.response?.usage, payload?.usage])
      for (const [key, value] of Object.entries(usage ?? {}))
        if (value !== null && value !== undefined) merged[key] = value;

  if (protocol === 'anthropic-messages') {
    const uncached = count(merged.input_tokens);
    const output = count(merged.output_tokens);
    if (uncached === null && output === null) return null;
    const cacheRead = count(merged.cache_read_input_tokens);
    const written = count(merged.cache_creation_input_tokens);
    const long = count(merged.cache_creation?.ephemeral_1h_input_tokens) ?? 0;
    return {
      input: uncached === null ? null : uncached + (cacheRead ?? 0) + (written ?? 0),
      output,
      cacheRead,
      cacheWrite: written === null ? null : Math.max(written - long, 0),
      cacheWriteLong: written === null ? null : long,
    };
  }
  const input = count(merged.prompt_tokens) ?? count(merged.input_tokens);
  const output = count(merged.completion_tokens) ?? count(merged.output_tokens);
  if (input === null && output === null) return null;
  const details = merged.prompt_tokens_details ?? merged.input_tokens_details;
  return { input, output, cacheRead: count(details?.cached_tokens) };
}
