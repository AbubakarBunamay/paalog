import { describe, expect, it } from 'vitest';
import { diffContext } from './context.js';

const block = (text: string, role = 'user') => ({
  id: text,
  requestId: 'r',
  direction: 'request' as const,
  role,
  kind: 'text',
  text,
  bytes: text.length,
});

describe('context diff', () => {
  it('categorizes added, removed, modified and repeated retained blocks', () => {
    const result = diffContext(
      [block('same'), block('before'), block('removed')],
      [block('same'), block('after'), block('new', 'assistant'), block('new', 'assistant')],
    );
    expect(result.modified[0].before.text).toBe('before');
    expect(result.modified[0].after.text).toBe('after');
    expect(result.added.map((item) => item.text)).toEqual(['new', 'new']);
    expect(result.removed.map((item) => item.text)).toEqual(['removed']);
    expect(result.repeated[0].count).toBe(2);
  });
});
