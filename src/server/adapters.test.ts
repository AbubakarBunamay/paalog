import { describe, expect, it } from 'vitest';
import { detectProtocol, normalizeRequest, normalizeResponse } from './adapters.js';

describe('provider adapters', () => {
  it('detects supported HTTP protocol routes and request model', () => {
    expect(detectProtocol('/v1/messages')).toBe('anthropic-messages');
    expect(detectProtocol('/v1/chat/completions')).toBe('openai-chat');
    expect(normalizeRequest('anthropic-messages', '{"model":"claude-test"}').model).toBe(
      'claude-test',
    );
  });
  it('normalizes Anthropic JSON content and usage', () => {
    const result = normalizeResponse(
      'anthropic-messages',
      'application/json',
      JSON.stringify({
        content: [
          { type: 'text', text: 'hello' },
          { type: 'tool_use', id: 'tool-1' },
        ],
        usage: { input_tokens: 4, output_tokens: 7 },
      }),
    );
    expect(result).toMatchObject({ text: 'hello', toolCalls: 1, usage: { input: 4, output: 7 } });
  });
  it('normalizes fragmented-style SSE lines and keeps unknown usage null', () => {
    const result = normalizeResponse(
      'openai-chat',
      'text/event-stream',
      'data: {"choices":[{"delta":{"content":"hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo","tool_calls":[{"id":"t"}]}}]}\n\ndata: [DONE]\n',
    );
    expect(result.text).toBe('hello');
    expect(result.toolCalls).toBe(1);
    expect(result.usage).toBeNull();
  });
  it('normalizes OpenAI Responses output items and typed events', () => {
    const json = normalizeResponse(
      'openai-responses',
      'application/json',
      JSON.stringify({
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'hi' }] },
          { type: 'function_call', call_id: 'c' },
        ],
        usage: { input_tokens: 9, output_tokens: 2 },
      }),
    );
    expect(json).toMatchObject({ text: 'hi', toolCalls: 1, usage: { input: 9, output: 2 } });
    const stream = normalizeResponse(
      'openai-responses',
      'text/event-stream',
      'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.output_item.added","item":{"type":"function_call"}}\n',
    );
    expect(stream).toMatchObject({ text: 'ok', toolCalls: 1 });
  });
});
