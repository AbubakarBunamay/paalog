import { describe, expect, it } from 'vitest';
import { CHATGPT_API, codexTarget, OPENAI_API, joinUpstream, redactText } from './proxy-utils.js';

describe('proxy boundaries', () => {
  it('joins configured base paths without allowing request authority override', () => {
    expect(joinUpstream('https://api.example.test/v1', '/messages?stream=true').toString()).toBe(
      'https://api.example.test/v1/messages?stream=true',
    );
    expect(joinUpstream('http://127.0.0.1:8645', '/v1/chat/completions').toString()).toBe(
      'http://127.0.0.1:8645/v1/chat/completions',
    );
    expect(() => joinUpstream('https://user:pass@api.example.test', '/x')).toThrow(/userinfo/);
    expect(() => joinUpstream('ftp://api.example.test', '/x')).toThrow(/http or https/);
  });
  it('redacts common credential shapes before persistence', () => {
    expect(redactText('Authorization: Bearer secret-token sk-123456789012')).toContain(
      '[REDACTED]',
    );
    expect(redactText('api_key=topsecret')).toContain('[REDACTED]');
    expect(redactText('api_key=topsecret')).not.toContain('topsecret');
    expect(redactText('{"apiKey":"json-secret","authorization":"header-secret"}')).not.toContain(
      'json-secret',
    );
    expect(redactText('{"apiKey":"json-secret","authorization":"header-secret"}')).not.toContain(
      'header-secret',
    );
  });
  it('accepts a client base URL with a trailing slash', () => {
    expect(joinUpstream('https://api.example.com/v1', '//v1/chat/completions').href).toBe(
      'https://api.example.com/v1/chat/completions',
    );
  });
});

describe('codexTarget', () => {
  const chatgpt = { 'chatgpt-account-id': 'a' };
  const url = (upstream: string, target: string, headers: Record<string, string>) => {
    const to = codexTarget(upstream, target, headers);
    return joinUpstream(to.upstream, to.target).href;
  };
  it('sends each kind of sign-in to its own address', () => {
    expect(url(OPENAI_API, '/v1/responses', {})).toBe(`${OPENAI_API}/responses`);
    expect(url(OPENAI_API, '/v1/responses', chatgpt)).toBe(`${CHATGPT_API}/responses`);
    expect(url(OPENAI_API, '/v1/models?client_version=1', chatgpt)).toBe(
      `${CHATGPT_API}/models?client_version=1`,
    );
  });
  it('leaves an address alone that someone chose', () => {
    expect(url('https://gateway.example/v1', '/v1/responses', chatgpt)).toBe(
      'https://gateway.example/v1/responses',
    );
  });
});
