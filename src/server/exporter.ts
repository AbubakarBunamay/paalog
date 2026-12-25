import { isIPv6 } from 'node:net';
import type { Exchange } from '../shared/exchange.js';
import { exchangeHash } from '../shared/exchange.js';
import type { Storage } from './storage.js';
import { VERSION } from './version.js';

/** Text above this cannot be written as one JSON document. */
const MAX_CONTENT_BYTES = 256 * 1024 * 1024;

/** Error messages from the network name the address that failed. */
export const withoutAddresses = (text: string) =>
  text
    .replace(/\b(E[A-Z]{4,}) [\da-f:.]*[:.][\da-f:.]+(%\w+)?(:\d+)?( - Local \([^)]*\))?/gi, '$1')
    .replace(
      /(?<![\w:])\[?([\da-f]*:[\da-f:.]*[\da-f:])(%\w+)?\]?(:\d+)?/gi,
      (found, address: string) =>
        isIPv6(address) || isIPv6(address.replace(/:\d+$/, '')) ? '[address]' : found,
    )
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '[address]');

/**
 * Builds an export. The summary profile removes everything derived from prompt or response text,
 * including the automatic session title and per-request summaries.
 */
export function buildExport(
  storage: Storage,
  sessionId: string,
  profile: 'summary' | 'content',
): (Exchange & { snapshotHash: string }) | null {
  const session = storage.getSession(sessionId);
  if (!session) return null;
  const full = profile === 'content';
  // Addresses describe this computer and its network, so they never leave with a session.
  const requests = storage.listRequests(sessionId).map((request) => ({
    ...request,
    network: undefined,
    captureWarning: request.captureWarning && withoutAddresses(request.captureWarning),
  }));
  const recorded = full ? storage.listContent(sessionId) : [];
  if (recorded.reduce((sum, { text }) => sum + text.length, 0) > MAX_CONTENT_BYTES)
    throw new Error('This session is too large to export with prompts and responses');
  const exchange: Exchange = {
    schema: 'paalog.exchange/v1',
    generator: `paalog@${VERSION}`,
    exportedAt: new Date().toISOString(),
    profile,
    session: full ? session : { ...session, title: null },
    requests: full ? requests : requests.map((request) => ({ ...request, summary: null })),
    diagnostics: storage
      .listDiagnostics(sessionId)
      .map((item) => ({ ...item, evidence: item.evidence.map(withoutAddresses) })),
    ...(full
      ? {
          content: recorded.map(({ requestId, direction, role, kind, text, bytes }) => ({
            requestId,
            direction,
            role,
            kind,
            text,
            bytes,
          })),
        }
      : {}),
  };
  return { ...exchange, snapshotHash: exchangeHash(exchange) };
}
