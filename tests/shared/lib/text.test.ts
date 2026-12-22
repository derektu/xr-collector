// Broken, a long message or diagnostic fills the activity page, a notification or the log, or loses the part
// that says what went wrong.
import { describe, expect, it } from 'vitest';
import { limitText } from '../../../src/shared/lib/text.js';

describe('limitText', () => {
  it.each([
    ['keeps the start of a message', 'head', 'abc…'],
    ['keeps the end of diagnostic output, where a tool prints the error that stopped it', 'tail', '…def'],
  ] as const)('%s', (_case, keep, expected) => {
    expect(limitText('abcdef', 4, keep)).toBe(expected);
  });

  it('leaves text within the limit unchanged and counts characters, not UTF-16 units', () => {
    expect(limitText('長長長長', 4, 'head')).toBe('長長長長');
    expect(limitText('😀😀😀😀😀', 4, 'head')).toBe('😀😀😀…');
  });
});
