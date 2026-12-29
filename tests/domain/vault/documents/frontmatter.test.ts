// Broken, frontmatter parsing splits the document inside a YAML value or corrupts the file round-trip.
import { describe, expect, it } from 'vitest';
import { splitFrontmatter } from '../../../../src/domain/vault/documents/frontmatter.js';

describe('splitFrontmatter', () => {
  it.each<[string, string, { frontmatter: string; closingFence: string; body: string }]>([
    ['LF with body', '---\ntitle: Hello\n---\nBody\n', { frontmatter: 'title: Hello', closingFence: '\n---\n', body: 'Body\n' }],
    ['CRLF with body', '---\r\ntitle: Hello\r\n---\r\nLine 1\r\nLine 2\r\n', { frontmatter: 'title: Hello', closingFence: '\n---\n', body: 'Line 1\nLine 2\n' }],
    ['no body and no trailing newline', '---\ntitle: Empty\n---', { frontmatter: 'title: Empty', closingFence: '\n---', body: '' }],
    ['no body with trailing newline', '---\ntitle: Empty\n---\n', { frontmatter: 'title: Empty', closingFence: '\n---\n', body: '' }],
    ['key and value containing ---foo inside frontmatter', '---\ntitle: has ---foo\n---foo: kept\n---\nBody', { frontmatter: 'title: has ---foo\n---foo: kept', closingFence: '\n---\n', body: 'Body' }],
    ['closing fence with trailing spaces and tabs', '---\ntitle: Spaced\n--- \t \nBody', { frontmatter: 'title: Spaced', closingFence: '\n--- \t \n', body: 'Body' }],
    ['closing fence with trailing tabs at EOF', '---\ntitle: Spaced\n---\t ', { frontmatter: 'title: Spaced', closingFence: '\n---\t ', body: '' }],
    ['body containing a second --- horizontal rule', '---\ntitle: Rule\n---\nFirst\n\n---\n\nSecond', { frontmatter: 'title: Rule', closingFence: '\n---\n', body: 'First\n\n---\n\nSecond' }],
  ])('splits %s and reassembles verbatim', (_label, raw, expected) => {
    const parts = splitFrontmatter(raw);
    expect(parts).toEqual(expected);
    if (!parts) return;
    expect(`---\n${parts.frontmatter}${parts.closingFence}${parts.body}`).toBe(raw.replace(/\r\n/gu, '\n'));
  });

  it.each([
    ['unclosed fence with non-whitespace suffix', '---\ntitle: Unclosed\n---suffix'],
    ['missing opening fence', 'title: Plain\n---\nBody'],
  ])('returns null on %s', (_label, raw) => {
    expect(splitFrontmatter(raw)).toBeNull();
  });
});
