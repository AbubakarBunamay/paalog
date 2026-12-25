import { describe, expect, it } from 'vitest';
import { destinations, phases, placeOf, placeOfRequest, urlOf } from './network.js';

const session = { provider: 'api.example.com' };
const request = (route: string, origin: string | null, server: string | null = null) => ({
  route,
  method: 'POST',
  lifecycle: 'completed' as const,
  network: origin
    ? { origin, client: null, listener: null, server, tls: null, reused: false, connectMs: null }
    : null,
});

describe('network', () => {
  it('tells this computer and the local network from the internet', () => {
    for (const address of ['localhost:11434', '127.0.0.1:80', '[::1]:80', '127.9.0.1'])
      expect(placeOf(address)).toBe('This computer');
    for (const address of [
      '192.168.1.4:8000',
      '10.0.0.2',
      '172.20.1.1',
      '[fd12::1]:443',
      'nas.local',
    ])
      expect(placeOf(address)).toBe('Your network');
    for (const address of [
      'api.anthropic.com',
      '172.32.0.1',
      '[2607:6bc0::10]:443',
      '10.example.com',
      'fdic.gov',
      '127.0.0.1.example.com',
    ])
      expect(placeOf(address)).toBe('Internet');
  });
  it('trusts the address that answered over the name', () => {
    expect(placeOfRequest(request('/v1', 'https://gateway.example', '10.0.0.8:443'), session)).toBe(
      'Your network',
    );
    expect(placeOfRequest(request('/v1', null), session)).toBe('Internet');
  });
  it('groups requests by address and copes with recordings that have none', () => {
    const items = [
      request('/v1/models', 'http://127.0.0.1:11434'),
      request('/v1/messages', null),
      request('/v1/messages', null),
    ];
    expect(urlOf(items[0], session)).toBe('http://127.0.0.1:11434/v1/models');
    expect(destinations(items, session).map(({ url, requests }) => [url, requests.length])).toEqual(
      [
        ['api.example.com/v1/messages', 2],
        ['http://127.0.0.1:11434/v1/models', 1],
      ],
    );
  });
  it('splits the time without exceeding it', () => {
    const { network } = request('/', 'https://a.example');
    expect(
      phases({ network: { ...network!, connectMs: 40 }, firstContentMs: 100, durationMs: 250 }),
    ).toEqual({ connecting: 40, waiting: 60, receiving: 150 });
    expect(
      phases({ network: { ...network!, connectMs: 900 }, firstContentMs: null, durationMs: 250 }),
    ).toEqual({ connecting: 250, waiting: 0, receiving: 0 });
    expect(phases({ network: null, firstContentMs: null, durationMs: null })).toBeNull();
  });
});
