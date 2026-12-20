// Broken, titles longer than the cap end with a trailing space when truncated at a word boundary.
import { describe, expect, it } from 'vitest';
import { sanitizeTitle } from '../../../src/shared/documents/document-text.js';

describe('sanitizeTitle', () => {
  it('trims trailing whitespace left after truncating at maxLength', () => {
    const input = `${'a'.repeat(299)} bcd`;
    const result = sanitizeTitle(input);
    expect(result).toBe('a'.repeat(299));
    expect(result?.endsWith(' ')).toBe(false);
  });

  it('strips control characters, collapses whitespace, and returns null when empty', () => {
    expect(sanitizeTitle('  hello\u0007\n\tworld  ')).toBe('hello world');
    expect(sanitizeTitle(' \u0000\t ')).toBeNull();
    expect(sanitizeTitle(null)).toBeNull();
  });
});
