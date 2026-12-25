import { z } from 'zod';
import {
  MAX_EXCHANGE_BYTES,
  exchangeHash,
  exchangeSummary,
  parseExchange,
  type Exchange,
} from '../shared/exchange.js';

export function previewExchange(input: unknown) {
  const exchange = parseExchange(input);
  const encoded = Buffer.byteLength(JSON.stringify(exchange), 'utf8');
  if (encoded > MAX_EXCHANGE_BYTES) throw new Error('This file exceeds the 64 MiB import limit');
  return {
    exchange,
    hash: exchangeHash(exchange),
    summary: exchangeSummary(exchange),
    bytes: encoded,
  };
}

export function importError(error: unknown): string {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    if (issue.path[0] === 'schema' || !issue.path.length) return 'This file is not a PaaLog export';
    return `Not a valid PaaLog export: ${issue.path.join('.') || 'document'}: ${issue.message}`;
  }
  if (error instanceof SyntaxError) return 'This file is not JSON';
  return error instanceof Error ? error.message : 'Not a valid PaaLog export';
}

export function assertPreviewHash(exchange: Exchange, expectedHash: string): void {
  if (exchangeHash(exchange) !== expectedHash)
    throw new Error('Import preview hash does not match the submitted document');
}
