// Broken, titles longer than the cap end with a trailing space when truncated at a word boundary, or the words of a
// transcript or post change in the document, its excerpt or its search snippet.
import { describe, expect, it } from 'vitest';
import { documentExcerpt, escapeMarkdownText, markdownToPlainText, sanitizeTitle } from '../../../src/shared/documents/document-text.js';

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

describe('escapeMarkdownText', () => {
  it.each([
    ['breaks lines where the text does and keeps blank lines as paragraph breaks', '第一行\n第二行\r\n\r\n\n  第二段  ', '第一行\\\n第二行\n\n第二段'],
    ['keeps an address whole and clickable', '見 https://example.com/a_b*c?x=1&y=2#z，再說', '見 <https://example.com/a_b*c?x=1&y=2#z>，再說'],
    ['keeps line starts literal', '# 標題\n## 小標\n#標籤\n> 引言\n- 一\n1. 二\n+ 三\n---\n===', '\\# 標題\\\n\\## 小標\\\n#標籤\\\n\\> 引言\\\n\\- 一\\\n1\\. 二\\\n\\+ 三\\\n\\---\\\n\\==='],
    ['keeps markup, entities and code literal', '<b>粗</b> &amp; `碼` ~~刪~~ |格| AT&T', '\\<b\\>粗\\</b\\> \\&amp; \\`碼\\` \\~\\~刪\\~\\~ \\|格\\| AT\\&T'],
  ])('%s', (_case, text, markdown) => {
    expect(escapeMarkdownText(text)).toBe(markdown);
    expect(markdownToPlainText(markdown)).toBe(text.replace(/\s+/gu, ' ').trim());
  });

  it('shows an address in an excerpt and in a marked search snippet without its link syntax', () => {
    const body = escapeMarkdownText('讀 https://example.com/a_b_c 之後');
    expect(documentExcerpt(body)).toBe('讀 https://example.com/a_b_c 之後');
    expect(markdownToPlainText('讀 <https://<mark>example</mark>.com/a_b_c> 之後')).toBe('讀 https://<mark>example</mark>.com/a_b_c 之後');
  });
});
