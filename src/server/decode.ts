import * as zlib from 'node:zlib';
import type { Transform } from 'node:stream';

function decoder(encoding: string): Transform | null {
  // Sync flushing yields whatever decoded cleanly when a body was cut short.
  const flush = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip(flush);
    case 'deflate':
      return zlib.createInflate(flush);
    case 'br':
      return zlib.createBrotliDecompress({
        finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
      });
    case 'zstd':
      return zlib.createZstdDecompress({ finishFlush: zlib.constants.ZSTD_e_flush });
    default:
      return null;
  }
}

/**
 * Decompresses an observed copy of a body. Forwarded bytes are never touched, and output is
 * bounded so a small compressed body cannot exhaust memory.
 */
export async function decodeBody(
  body: Buffer,
  encodingHeader: string | undefined,
  limit: number,
): Promise<{ text: string; warning: string | null }> {
  const encoding = (encodingHeader ?? 'identity').trim().toLowerCase();
  if (!body.length || encoding === 'identity' || encoding === '')
    return { text: body.toString('utf8'), warning: null };
  const stream = decoder(encoding);
  if (!stream) return { text: '', warning: `Body encoding "${encoding}" cannot be inspected.` };
  const chunks: Buffer[] = [];
  let total = 0;
  let warning: string | null = null;
  await new Promise<void>((resolve) => {
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk.subarray(0, limit - total));
      total += chunk.length;
      if (total > limit) {
        warning = 'Decompressed body exceeded the observation limit.';
        stream.destroy();
        resolve();
      }
    });
    stream.on('end', resolve);
    stream.on('error', () => {
      warning = 'Body could not be fully decompressed.';
      resolve();
    });
    stream.end(body);
  });
  if (!total) warning ??= 'Body could not be fully decompressed.';
  return { text: Buffer.concat(chunks).toString('utf8'), warning };
}
