import { createHash } from 'node:crypto';
import { viewsOf } from './analysis.js';
import type { StoredContent } from './storage.js';

export type ContextDiff = {
  added: StoredContent[];
  removed: StoredContent[];
  modified: Array<{ before: StoredContent; after: StoredContent }>;
  repeated: Array<{ block: StoredContent; count: number }>;
  caveats: string[];
};

/** Splits raw bodies into messages and tool blocks so a diff names what changed. */
export function contextBlocks(protocol: string, content: StoredContent[]): StoredContent[] {
  const { request } = viewsOf(protocol, content);
  if (!request) return content;
  const requestId = content[0].requestId;
  const block = (role: string, kind: string, text: string): StoredContent => ({
    id: '',
    requestId,
    direction: 'request',
    role,
    kind,
    text,
    bytes: Buffer.byteLength(text),
  });
  return [
    ...(request.system ? [block('system', 'text', request.system)] : []),
    ...request.tools.map((tool) =>
      block('system', 'tool_definition', `${tool.name}: ${tool.description}`),
    ),
    ...request.turns.flatMap((turn) =>
      turn.parts.map((part) =>
        block(turn.role, part.kind, part.name ? `${part.name} ${part.text}` : part.text),
      ),
    ),
  ];
}

export function diffContext(left: StoredContent[], right: StoredContent[]): ContextDiff {
  const usedLeft = new Set<number>();
  const added: StoredContent[] = [];
  const removed: StoredContent[] = [];
  const modified: Array<{ before: StoredContent; after: StoredContent }> = [];
  const leftByShape = new Map<string, number[]>();
  left.forEach((block, index) => {
    const shape = `${block.direction}|${block.role}|${block.kind}`;
    leftByShape.set(shape, [...(leftByShape.get(shape) ?? []), index]);
  });
  right.forEach((block) => {
    const exact = left.findIndex(
      (candidate, index) => !usedLeft.has(index) && fingerprint(candidate) === fingerprint(block),
    );
    if (exact >= 0) {
      usedLeft.add(exact);
      return;
    }
    const shape = `${block.direction}|${block.role}|${block.kind}`;
    const candidateIndex = (leftByShape.get(shape) ?? []).find((index) => !usedLeft.has(index));
    if (candidateIndex !== undefined) {
      usedLeft.add(candidateIndex);
      modified.push({ before: left[candidateIndex], after: block });
    } else added.push(block);
  });
  left.forEach((block, index) => {
    if (!usedLeft.has(index)) removed.push(block);
  });
  const counts = new Map<string, { block: StoredContent; count: number }>();
  right.forEach((block) => {
    const key = fingerprint(block);
    const item = counts.get(key) ?? { block, count: 0 };
    item.count += 1;
    counts.set(key, item);
  });
  const repeated = [...counts.values()].filter((item) => item.count > 1);
  return {
    added,
    removed,
    modified,
    repeated,
    caveats: [
      'Comparison uses retained/redacted representations only.',
      'A changed block does not establish why context changed or whether it affected answer quality.',
    ],
  };
}

function fingerprint(block: StoredContent): string {
  return createHash('sha256')
    .update(`${block.direction}|${block.role}|${block.kind}|${block.text}`)
    .digest('hex');
}
