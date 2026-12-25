export { redactText } from './redact.js';
import { URL } from 'node:url';

export function validateUpstream(value: string): URL {
  if (!URL.canParse(value))
    throw new Error(`'${value}' is not a web address. Use one such as https://api.example.com/v1`);
  const upstream = new URL(value);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:')
    throw new Error('Upstream URL must use http or https');
  if (upstream.username || upstream.password)
    throw new Error('Upstream URL must not contain userinfo');
  return upstream;
}

export function joinUpstream(upstream: string, requestUrl: string): URL {
  const base = validateUpstream(upstream);
  // A base URL with a trailing slash gives //v1/..., which would otherwise parse as a host name.
  const incoming = new URL(requestUrl.replace(/^\/+/, '/'), 'http://paalog.local');
  const basePath = base.pathname.replace(/\/+$/, '');
  let path = incoming.pathname;
  // Clients disagree on whether the base URL already contains /v1. When both sides name the
  // same version segment, keep one: /v1 + /v1/messages is /v1/messages.
  const version = /\/v\d+[a-z0-9]*$/.exec(basePath)?.[0];
  if (version && (path === version || path.startsWith(`${version}/`)))
    path = path.slice(version.length);
  base.pathname = `${basePath}${path}`.replace(/\/{2,}/g, '/');
  base.search = incoming.search;
  return base;
}

export const OPENAI_API = 'https://api.openai.com/v1';
export const CHATGPT_API = 'https://chatgpt.com/backend-api/codex';

/**
 * Codex signed in with ChatGPT talks to another address than Codex with an API key, and says which
 * it is with a header. Both addresses are fixed here, so a request can choose only between them.
 */
export function codexTarget(
  upstream: string,
  target: string,
  headers: Record<string, string | string[] | undefined>,
): { upstream: string; target: string } {
  if (upstream.replace(/\/+$/, '') !== OPENAI_API || !headers['chatgpt-account-id'])
    return { upstream, target };
  return { upstream: CHATGPT_API, target: target.replace(/^\/+v1(?=[/?]|$)/, '') || '/' };
}

export const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'expect',
  'proxy-connection',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/** Copies end-to-end headers. Repeated values stay arrays so Set-Cookie is not merged. */
export function forwardHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const nominated = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase()),
  );
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(name) || nominated.has(name)) continue;
    result[key] = value;
  }
  return result;
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const { hostname } = new URL(`http://${host}`);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  } catch {
    return false;
  }
}
