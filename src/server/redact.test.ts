import { describe, expect, it } from 'vitest';
import { parseResponse } from '../shared/conversation.js';
import { redactText } from './redact.js';

describe('redaction', () => {
  it('keeps JSON valid when a secret sits inside an escaped string', () => {
    const body = JSON.stringify({ text: 'run with api_key="hunter2secret" please' });
    const result = redactText(body);
    expect(result).not.toContain('hunter2secret');
    expect(JSON.parse(result).text).toContain('please');
  });
  it('redacts by key name without touching schemas or counters', () => {
    const result = JSON.parse(
      redactText(
        JSON.stringify({
          password: 'abc',
          max_tokens: 5,
          properties: { secret: { type: 'string' } },
        }),
      ),
    );
    expect(result).toEqual({
      password: '[REDACTED]',
      max_tokens: 5,
      properties: { secret: { type: 'string' } },
    });
  });
  it.each([
    'sk-ant-REDACTED',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'AKIAABCDEFGHIJKLMNOP',
    'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4',
  ])('removes %s', (secret) => {
    expect(redactText(`{"text":"value ${secret} end"}`)).not.toContain(secret);
    expect(redactText(`plain ${secret} text`)).not.toContain(secret);
  });
  it('removes env-style assignments, bearer tokens and URL passwords', () => {
    const result = redactText(
      'AWS_SECRET_ACCESS_KEY=abcd1234 Authorization: Bearer abcdefgh1234 postgres://me:pa55word@db/x',
    );
    for (const secret of ['abcd1234', 'abcdefgh1234', 'pa55word'])
      expect(result).not.toContain(secret);
  });
  it('redacts event streams line by line and leaves them parseable', () => {
    const result = redactText(
      'event: delta\ndata: {"text":"password=\\"letmein99\\""}\n\ndata: [DONE]\n\n',
    );
    expect(result).not.toContain('letmein99');
    expect(() => JSON.parse(result.split('\n')[1].slice(6))).not.toThrow();
    expect(result).toContain('data: [DONE]');
  });
  it('still applies patterns to truncated JSON', () => {
    expect(redactText('{"a":"token sk-abcdefghijklmnop')).not.toContain('sk-abcdefghijklmnop');
  });
  it('finds a key split across streamed events and keeps the text readable', () => {
    const delta = (text: string) =>
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`;
    const result = redactText(
      ['Your key is sk-ant', '-api03-ABCD', 'EFGHIJKLMNOP', ' ok'].map(delta).join(''),
    );
    expect(result).not.toMatch(/api03|EFGH/);
    expect(parseResponse('anthropic-messages', 'text/event-stream', result)?.parts[0].text).toBe(
      'Your key is [REDACTED_API_KEY] ok',
    );
  });
  it('checks streamed tool arguments per call', () => {
    const call = (index: number, args: string) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: args } }] } }] })}\n\n`;
    const result = redactText(
      call(0, '{"pass') + call(1, '{"path":') + call(0, 'word":"hunter two"}') + call(1, '"a.ts"}'),
    );
    expect(result).not.toContain('hunter');
    const parts = parseResponse('openai-chat', 'text/event-stream', result)!.parts;
    expect(parts.map((part) => JSON.parse(part.text))).toEqual([
      { password: '[REDACTED]' },
      { path: 'a.ts' },
    ]);
  });
  it('reads JSON inside strings, and leaves it alone when clean', () => {
    const clean = '{ "path": "a.ts" }';
    const body = { a: '{"secret":"s3cr3tvalue","db_password":"two words"}', b: clean };
    const result = JSON.parse(redactText(JSON.stringify(body)));
    expect(result.a).not.toMatch(/s3cr3t|two|words/);
    expect(result.b).toBe(clean);
  });
  it('removes whole quoted values from truncated bodies', () => {
    const result = redactText(
      '{"secret":"s3cr3tvalue","password":"correct horse battery","x":"{\\"api_key\\":\\"abc def\\"}","cut":"',
    );
    expect(result).not.toMatch(/s3cr3t|correct|horse|battery|abc|def/);
    expect(redactText('password="correct horse battery" next')).toBe('password="[REDACTED]" next');
  });
  it.each([
    ['dashes', '-'.repeat(400_000)],
    ['base64url', 'Ab-_9xKq'.repeat(50_000)],
    ['key names', 'api_key_'.repeat(50_000)],
    ['token starts', '-eyJabcdefgh'.repeat(30_000)],
    ['schemes', 'a.b+c-'.repeat(60_000)],
    ['backslashes', '\\'.repeat(400_000)],
    ['spaces', `password${' '.repeat(400_000)}`],
    ['quotes', '"password":'.repeat(30_000)],
  ])('stays fast on 400 KB of %s', (_, text) => {
    const began = performance.now();
    redactText(text);
    redactText(JSON.stringify({ text }));
    expect(performance.now() - began).toBeLessThan(1500);
  });
  it.each([
    'hf_abcdefghijklmnopqrstuvwxyz01234567',
    'gsk_abcdefghijklmnopqrstuvwxyz01234567',
    'xai-abcdefghijklmnopqrstuvwxyz01234567',
    'whsec_abcdefghijklmnopqrstuvwxyz01',
    // Joined here so that scanners do not take the example for a real key.
    ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_'),
  ])('removes %s', (secret) => {
    expect(redactText(`{"text":"value ${secret} end"}`)).not.toContain(secret);
  });
  it('removes numbers and lists under secret names', () => {
    const body = { password: 12345678, api_key: ['first-value', 2], secret: { type: 'string' } };
    expect(JSON.parse(redactText(JSON.stringify(body)))).toEqual({
      password: '[REDACTED]',
      api_key: ['[REDACTED]', '[REDACTED]'],
      secret: { type: 'string' },
    });
  });
  it('removes tokens that look like credentials and keeps ordinary words', () => {
    const secret = 'abcdefgh12345678ijkl';
    for (const text of [
      `{"token":"${secret}"}`,
      `{"bot_token":"${secret}"`,
      `{"text":"HF_TOKEN=${secret}"}`,
      JSON.stringify({ text: `{"token":"${secret}", cut` }),
    ])
      expect(redactText(text)).not.toContain(secret);
    for (const text of [
      '{"token":"Hello","logprob":-0.1}',
      '{"text":"GITHUB_TOKEN=process.env.OTHER_TOKEN_NAME"}',
      '{"text":"const token = readTokenFromRequest2(request)"}',
    ])
      expect(redactText(text)).toBe(text);
  });
  it.each([
    'Explain the basic architecture of a compiler',
    'basic JavaScript, basic HTTP/1.1 and basic functionality',
    'How does bearer authentication work?',
    'login(password: string, apiKey: string) {',
    'def login(password: str, api_key: str = None):',
    'new Client({ apiKey: process.env.OPENAI_API_KEY })',
    'api_key=os.environ["OPENAI_API_KEY"]',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(redactText(text)).toBe(text);
    expect(JSON.parse(redactText(JSON.stringify({ text }))).text).toBe(text);
  });
  it.each([
    'Authorization: Bearer opaquetoken',
    'curl -H "authorization: basic dXNlcjpw"',
    'send bearer opaque7token',
    'use Basic dXNlcjpwYXNzd29yZA==',
    'password: stringent',
    'password: none-of-them',
  ])('still removes the credential in: %s', (text) => {
    const secret = text.split(/[ "]+/).filter(Boolean).at(-1)!;
    expect(redactText(text)).not.toContain(secret);
    expect(redactText(JSON.stringify({ text }))).not.toContain(secret);
  });
  it('reads camelCase names, whole or cut short', () => {
    const body = {
      dbPassword: 'Tr0ub4dor-horse',
      awsSecretAccessKey: 'wJalrXUtnFEMI',
      openAIApiKey: 'plainvalue',
      dbpassword: 'lowercase-one',
      githubToken: 'abcdefgh12345678ijkl',
    };
    const text = JSON.stringify(body);
    expect(Object.values(JSON.parse(redactText(text)))).toEqual(Array(5).fill('[REDACTED]'));
    for (const cut of [`${text.slice(0, -1)},"x":"cut`, JSON.stringify({ text: `see ${text}` })])
      for (const secret of Object.values(body)) expect(redactText(cut)).not.toContain(secret);
  });
  it('removes a list under a secret name from a truncated body', () => {
    const result = redactText('{"api_key":["first-value","b"],"path":"a.ts","x":"cut');
    expect(result).toBe('{"api_key":[[REDACTED]],"path":"a.ts","x":"cut');
    expect(redactText('{"api_key":["first-value","sec')).not.toMatch(/first|sec/);
  });
  it('keeps cursors, log probabilities and large integers', () => {
    for (const text of [
      '{"next_page_token":"CAoQAA1234567890abcd"}',
      '{"nextPageToken":"CAoQAA1234567890abcd","x":"cut',
      '{"token":"internationalization"}',
      '{"token":"----------------"}',
      '{"id":12345678901234567890,"list":[-98765432109876543210,1.5]}',
    ])
      expect(redactText(text)).toBe(text);
    expect(redactText('{"password":12345678901234567890}')).toBe('{"password":"[REDACTED]"}');
  });
});
