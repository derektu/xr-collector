// Broken, extracted Markdown corrupts HTML literals inside multi-backtick code spans or
// closes fenced code blocks early on language-tagged or nested fences.
import { describe, expect, it } from 'vitest';
import { normalizeMarkdown } from '../../../src/domain/file-extraction/post-process.js';

describe('normalizeMarkdown code spans and fences', () => {
  it('preserves HTML tags inside double- and triple-backtick inline code spans while normalizing surrounding text', () => {
    const input = [
      'Before <u>strip</u> ``a ` <u>keep</u>`` middle <s>strike</s> ```code ` with <s>keep</s>``` after 10<sup>6</sup>',
      'Simple double: ``<u>keep-double</u>`` and <u>strip-after</u>',
    ].join('\n');

    expect(normalizeMarkdown(input)).toBe([
      'Before strip ``a ` <u>keep</u>`` middle ~~strike~~ ```code ` with <s>keep</s>``` after 10^6',
      'Simple double: ``<u>keep-double</u>`` and strip-after',
    ].join('\n'));
  });

  it('normalizes text around unmatched backtick runs without blocking later spans or trailing text', () => {
    expect(normalizeMarkdown('Lone ` <u>norm</u>')).toBe('Lone ` norm');
    expect(normalizeMarkdown('``unmatched <u>norm</u> `<u>keep</u>` <s>del</s>')).toBe(
      '``unmatched norm `<u>keep</u>` ~~del~~',
    );
    expect(normalizeMarkdown('``a ` b`` and `<u>keep</u>` <u>tail</u>')).toBe(
      '``a ` b`` and `<u>keep</u>` tail',
    );

    const manyUnmatched = Array.from({ length: 200 }, (_, index) => `${'`'.repeat((index % 5) + 1)} x `).join('')
      + '<u>tail</u>';
    const normalized = normalizeMarkdown(manyUnmatched);
    expect(normalized.endsWith('tail')).toBe(true);
    expect(normalized).not.toContain('<u>tail</u>');
  });

  it('treats single-line backtick spans at the start of a line as inline code instead of an opening fence', () => {
    const input = [
      '```<u>keep</u>``` and <u>after</u>',
      'Next line <s>strike</s>',
    ].join('\n');

    expect(normalizeMarkdown(input)).toBe([
      '```<u>keep</u>``` and after',
      'Next line ~~strike~~',
    ].join('\n'));
  });

  it('keeps HTML untouched inside language-tagged backtick and tilde fences and ignores shorter or tagged inner fences', () => {
    const input = [
      '````markdown',
      '```ts',
      'const snippet = "<u>keep1</u><br><s>keep2</s>";',
      '```',
      '<u>after-shorter-fence</u>',
      '````ts',
      '<u>still-inside</u>',
      '````   ',
      'Outside <u>normalized</u>',
      '',
      '~~~ `xml`',
      '```',
      '~~~html',
      '<u>keep-tilde</u><br>H<sub>2</sub>O',
      '~~~~',
      'After tilde <s>done</s>',
    ].join('\n');

    expect(normalizeMarkdown(input)).toBe([
      '````markdown',
      '```ts',
      'const snippet = "<u>keep1</u><br><s>keep2</s>";',
      '```',
      '<u>after-shorter-fence</u>',
      '````ts',
      '<u>still-inside</u>',
      '````   ',
      'Outside normalized',
      '',
      '~~~ `xml`',
      '```',
      '~~~html',
      '<u>keep-tilde</u><br>H<sub>2</sub>O',
      '~~~~',
      'After tilde ~~done~~',
    ].join('\n'));
  });

  it('closes CRLF-delimited code fences so text after the fence is still normalized', () => {
    const input = '```ts\r\n<u>in</u>\r\n```\r\nafter <u>out</u>';
    expect(normalizeMarkdown(input)).toBe('```ts\r\n<u>in</u>\r\n```\r\nafter out');
  });

  it('does not close a 3-backtick fence on a line with a language tag', () => {
    const input = [
      '```html',
      '```ts',
      '<u>still-fenced</u>',
      '```',
      '<u>outside</u>',
    ].join('\n');

    expect(normalizeMarkdown(input)).toBe([
      '```html',
      '```ts',
      '<u>still-fenced</u>',
      '```',
      'outside',
    ].join('\n'));
  });
});
