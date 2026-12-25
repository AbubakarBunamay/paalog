import { describe, expect, it } from 'vitest';
import {
  clientCommand,
  childEnvironment,
  providerPreset,
  resolveUpstream,
  PROVIDERS,
} from './providers.js';

describe('provider presets', () => {
  it('resolves safe presets without exposing credentials', () => {
    expect(providerPreset('openai').upstream).toBe('https://api.openai.com/v1');
    expect(providerPreset('ollama').local).toBe(true);
    expect(PROVIDERS.every((provider) => !('apiKey' in provider))).toBe(true);
  });
  it('supports protocol presets with an explicit user-owned upstream', () => {
    expect(providerPreset('openai-compatible')).toMatchObject({
      protocol: 'openai-chat',
      envVar: 'OPENAI_BASE_URL',
      status: 'tested',
    });
    expect(providerPreset('openai-compatible').upstream).toBeUndefined();
    expect(providerPreset('anthropic-compatible')).toMatchObject({
      protocol: 'anthropic-messages',
      envVar: 'ANTHROPIC_BASE_URL',
      status: 'tested',
    });
    expect(providerPreset('anthropic-compatible').upstream).toBeUndefined();
    expect(resolveUpstream(providerPreset('openai-compatible'), 'https://local.test/api')).toBe(
      'https://local.test/api',
    );
    expect(() => resolveUpstream(providerPreset('openai-compatible'))).toThrow(/needs --upstream/);
  });
  it('describes Hermes local proxy separately from private subscription transports', () => {
    expect(providerPreset('hermes-proxy')).toMatchObject({
      upstream: 'http://127.0.0.1:8645',
      protocol: 'openai-chat',
      envVar: 'OPENAI_BASE_URL',
      status: 'experimental',
    });
    expect(providerPreset('hermes-subscription')).toMatchObject({
      protocol: 'unknown',
      status: 'unsupported',
    });
    expect(providerPreset('hermes-subscription').upstream).toBeUndefined();
    expect(() => resolveUpstream(providerPreset('hermes-subscription'))).toThrow(/unsupported/);
  });
  it('describes OpenClaw as an explicit OpenAI-compatible route', () => {
    expect(providerPreset('openclaw')).toMatchObject({
      protocol: 'openai-chat',
      envVar: 'OPENAI_BASE_URL',
      local: false,
      status: 'experimental',
    });
    expect(() => resolveUpstream(providerPreset('openclaw'))).toThrow(/needs --upstream/);
  });
  it('sets only child endpoint routing and never stores credential values', () => {
    const environment = { OPENAI_API_KEY: 'do-not-copy', EXISTING: 'kept' };
    const child = childEnvironment(environment, 'http://127.0.0.1:4318', 'OPENAI_BASE_URL');
    expect(child).toMatchObject({
      OPENAI_API_KEY: 'do-not-copy',
      EXISTING: 'kept',
      OPENAI_BASE_URL: 'http://127.0.0.1:4318',
      PAALOG_PROXY_URL: 'http://127.0.0.1:4318',
    });
    expect(PROVIDERS).not.toContainEqual(
      expect.objectContaining({ OPENAI_API_KEY: expect.anything() }),
    );
  });
  it('rejects unknown presets clearly', () => {
    expect(() => providerPreset('subscription-login')).toThrow(/Unknown provider/);
  });
  it('hands Codex its address directly, unless it is already configured', () => {
    const url = 'http://127.0.0.1:4318/v1';
    const options = { variable: 'OPENAI_BASE_URL', hasKey: true };
    const command = clientCommand(['/usr/bin/codex', 'exec', 'hi'], url, options);
    expect(command.slice(-2)).toEqual(['exec', 'hi']);
    expect(command[4]).toContain(`base_url="${url}"`);
    expect(command[4]).toContain('env_key="OPENAI_API_KEY"');
    expect(clientCommand(['codex'], url, { ...options, hasKey: false })[4]).toContain(
      'requires_openai_auth=true',
    );
    // A prompt may talk about these settings without setting them.
    for (const prompt of ['explain model_provider = "x"', 'what does openai_base_url do'])
      expect(clientCommand(['codex', 'exec', prompt], url, options)).toContain('-c');
    for (const argv of [
      ['aider'],
      ['codex', '--oss'],
      ['codex', '-c', 'model_provider="x"'],
      ['codex', '--config=openai_base_url="http://x"'],
    ])
      expect(clientCommand(argv, url, options)).toBe(argv);
  });
});
