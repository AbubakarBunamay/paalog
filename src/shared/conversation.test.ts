import { describe, expect, it } from 'vitest';
import {
  latestPrompt,
  searchText,
  splitInjected,
  parseRequest,
  parseResponse,
  sharedTurns,
  sseData,
  summarize,
} from './conversation.js';

const stream = (...events: unknown[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');

describe('event streams', () => {
  it('handles CRLF, comments, multi-line data and a missing final newline', () => {
    expect(sseData(': hi\r\ndata: a\r\ndata: b\r\n\r\ndata: [DONE]\r\n\r\ndata: c')).toEqual([
      'a\nb',
      'c',
    ]);
  });
  it('reassembles Anthropic tool arguments sent in fragments', () => {
    const view = parseResponse(
      'anthropic-messages',
      'text/event-stream',
      stream(
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Loo' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'king' } },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 't1', name: 'read', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"path":' },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '"a.ts"}' },
        },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      ),
    )!;
    expect(view.parts[0]).toEqual({ kind: 'text', text: 'Looking' });
    expect(view.parts[1]).toMatchObject({ name: 'read', callId: 't1' });
    expect(JSON.parse(view.parts[1].text)).toEqual({ path: 'a.ts' });
    expect(view.stopReason).toBe('tool_use');
    expect(summarize(view)).toBe('Called read');
  });
  it('reassembles parallel Chat Completions calls', () => {
    const call = (index: number, part: object) => ({
      choices: [{ index: 0, delta: { tool_calls: [{ index, ...part }] } }],
    });
    const view = parseResponse(
      'openai-chat',
      'text/event-stream',
      stream(
        call(0, { id: 'a', function: { name: 'one', arguments: '{"x"' } }),
        call(1, { id: 'b', function: { name: 'two', arguments: '{}' } }),
        call(0, { function: { arguments: ':1}' } }),
      ),
    )!;
    expect(view.parts.map((part) => [part.name, part.callId])).toEqual([
      ['one', 'a'],
      ['two', 'b'],
    ]);
    expect(JSON.parse(view.parts[0].text)).toEqual({ x: 1 });
  });
  it('surfaces errors sent after streaming began', () => {
    const view = parseResponse(
      'anthropic-messages',
      'text/event-stream',
      stream({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    )!;
    expect(summarize(view)).toBe('Overloaded');
  });
});

describe('requests', () => {
  it('reads the same conversation from all three protocols', () => {
    const anthropic = parseRequest(
      'anthropic-messages',
      JSON.stringify({
        system: [{ type: 'text', text: 'Be brief' }],
        messages: [
          { role: 'user', content: '<system-reminder>x</system-reminder>' },
          { role: 'user', content: 'Fix it' },
          { role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'ls', input: {} }] },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: '1', content: 'a', is_error: true }],
          },
        ],
      }),
    )!;
    const chat = parseRequest(
      'openai-chat',
      JSON.stringify({
        messages: [
          { role: 'system', content: 'Be brief' },
          { role: 'user', content: 'Fix it' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: '1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: '1', content: 'a' },
        ],
      }),
    )!;
    const responses = parseRequest(
      'openai-responses',
      JSON.stringify({
        instructions: 'Be brief',
        input: [
          { role: 'user', content: 'Fix it' },
          { type: 'function_call', id: 'fc', call_id: '1', name: 'ls', arguments: '{}' },
          { type: 'function_call_output', call_id: '1', output: 'a' },
        ],
      }),
    )!;
    for (const view of [anthropic, chat, responses]) {
      expect(view.system).toBe('Be brief');
      expect(latestPrompt(view)).toBe('Fix it');
      const parts = view.turns.flatMap((turn) => turn.parts);
      expect(parts.find((part) => part.kind === 'tool_call')).toMatchObject({
        name: 'ls',
        callId: '1',
      });
      expect(parts.find((part) => part.kind === 'tool_result')).toMatchObject({
        callId: '1',
        text: 'a',
      });
    }
  });
  it('keeps unknown blocks visible and survives malformed shapes', () => {
    const view = parseRequest(
      'anthropic-messages',
      '{"messages":[{"role":"user","content":[{"type":"hologram","x":1},null]},null]}',
    )!;
    expect(view.turns[0].parts[0]).toMatchObject({ kind: 'other', name: 'hologram' });
    expect(parseRequest('openai-chat', '[1]')).toBeNull();
    expect(parseResponse('openai-chat', '', 'nope')).toBeNull();
  });
  it('counts the history two requests share', () => {
    const turn = (text: string) => ({ role: 'user', parts: [{ kind: 'text' as const, text }] });
    expect(sharedTurns([turn('a'), turn('b')], [turn('a'), turn('b'), turn('c')])).toBe(2);
    expect(sharedTurns([turn('a')], [turn('z')])).toBe(0);
  });
  it('names a session after the prompt, not the examples in front of it', () => {
    const view = parseRequest(
      'openai-chat',
      JSON.stringify({
        messages: [
          { role: 'user', content: 'Change get_factorial() to use math.factorial' },
          { role: 'assistant', content: 'Done' },
          { role: 'user', content: '"Fix the parser"\n\n# Rules\nReply in blocks' },
        ],
      }),
    );
    expect(latestPrompt(view)).toBe('Fix the parser');
  });
  it('separates client context from what was typed, and leaves HTML alone', () => {
    expect(
      splitInjected(
        '<system-reminder>a <b>x</b></system-reminder>\n<user_info>c</user_info>\nFix it',
      ),
    ).toEqual({
      injected: ['<system-reminder>a <b>x</b></system-reminder>', '<user_info>c</user_info>'],
      rest: 'Fix it',
    });
    for (const text of ['<div>Fix</div> this', '<system-reminder>never closed'])
      expect(splitInjected(text)).toEqual({ injected: [], rest: text });
  });
  it('collects only what a request added for search', () => {
    const messages = [
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'new question' },
    ];
    const text = searchText(parseRequest('openai-chat', JSON.stringify({ messages })), null);
    expect(text).toContain('new question');
    expect(text).not.toContain('old');
  });
});
