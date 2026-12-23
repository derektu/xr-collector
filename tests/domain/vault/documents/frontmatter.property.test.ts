// Broken, frontmatter parsing splits the document inside a YAML value or corrupts the file round-trip.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { splitFrontmatter } from '../../../../src/domain/vault/documents/frontmatter.js';
import { propertyOptions } from '../../../support/property.js';

const yamlKeyArb = fc.oneof(
  fc.constantFrom('title', 'status', 'note', 'custom_key', '中文鍵', '---foo', '----', '---bar'),
  fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u),
);

const safeScalarTextArb = fc.oneof(
  fc.constantFrom(
    '',
    'hello',
    '中文標題：含冒號與「引號」',
    'value with ---foo inside',
    'value with --- inside',
    '- leading dash',
    '# hash inside',
    'line1\n---foo\nline2',
    'line1\n---\nline2',
    'single\'quote and "double"',
  ),
  fc.string({ minLength: 0, maxLength: 40 }).filter((value) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)),
);

const yamlValueArb: fc.Arbitrary<unknown> = fc.oneof(
  safeScalarTextArb,
  fc.integer({ min: -1000, max: 1000 }),
  fc.boolean(),
  fc.array(safeScalarTextArb, { maxLength: 3 }),
  fc.dictionary(yamlKeyArb, safeScalarTextArb, { minKeys: 1, maxKeys: 3 }),
);

const yamlBlockArb = fc.tuple(
  fc.dictionary(yamlKeyArb, yamlValueArb, { minKeys: 1, maxKeys: 5 }),
  fc.array(fc.constantFrom('# 註解行', '# ---foo comment', '# --- comment'), { maxLength: 2 }),
  fc.boolean(),
).map(([record, comments, includeTrickyLine]) => {
  const rendered = stringify(record, { lineWidth: 0 }).trimEnd();
  const lines = [
    ...comments,
    rendered,
    ...(includeTrickyLine ? ['---foo: kept'] : []),
  ];
  return lines.join('\n');
}).filter((yaml) => !/(?:^|\n)---(?:\n|$)/u.test(yaml));

const bodyArb = fc.oneof(
  fc.constant(''),
  fc.constant('\n'),
  fc.constant('\n---\n\n正文分隔線後'),
  fc.constant('---\n第一行是分隔線'),
  fc.array(
    fc.constantFrom(
      '第一段正文',
      '---',
      '---foo',
      '# 標題',
      '- 項目一\n- 項目二',
      '```ts\nconst x = "---";\n```',
      '',
    ),
    { minLength: 1, maxLength: 5 },
  ).map((parts) => parts.join('\n')),
);

const eolArb = fc.constantFrom('\n', '\r\n');

describe('splitFrontmatter properties', () => {
  it('splits any valid YAML frontmatter and body without losing bytes across LF and CRLF', async () => {
    await fc.assert(
      fc.property(yamlBlockArb, bodyArb, eolArb, fc.boolean(), (yaml, body, eol, trailingNewlineWhenEmpty) => {
        const hasTrailingNewline = body.length > 0 || trailingNewlineWhenEmpty;
        const closing = hasTrailingNewline ? `${eol}---${eol}` : `${eol}---`;
        const raw = `---${eol}${yaml.replace(/\n/gu, eol)}${closing}${body.replace(/\n/gu, eol)}`;
        const normalizedRaw = raw.replace(/\r\n/gu, '\n');

        const parts = splitFrontmatter(raw);
        expect(parts).not.toBeNull();
        if (!parts) return;

        expect(parts.frontmatter).toBe(yaml);
        expect(parts.body).toBe(body);
        expect(parts.closingFence).toBe(hasTrailingNewline ? '\n---\n' : '\n---');
        expect(`---\n${parts.frontmatter}${parts.closingFence}${parts.body}`).toBe(normalizedRaw);
      }),
      propertyOptions(100),
    );
  });

  it('never splits prematurely on lines starting with --- followed by non-newline characters', async () => {
    const trickySuffixArb = fc.constantFrom('foo', '-extra', '123', '中文', '---');
    await fc.assert(
      fc.property(trickySuffixArb, safeScalarTextArb, bodyArb, eolArb, (suffix, value, body, eol) => {
        const key = `---${suffix}`;
        const yaml = stringify({ title: value, [key]: 'still-frontmatter' }, { lineWidth: 0 }).trimEnd();
        const raw = `---${eol}${yaml.replace(/\n/gu, eol)}${eol}---${eol}${body.replace(/\n/gu, eol)}`;

        const parts = splitFrontmatter(raw);
        expect(parts).not.toBeNull();
        if (!parts) return;

        expect(parts.frontmatter).toBe(yaml);
        expect(parts.body).toBe(body);
        expect(parse(parts.frontmatter)).toEqual({ title: value, [key]: 'still-frontmatter' });
      }),
      propertyOptions(100),
    );
  });

  it('returns null when the closing fence has non-whitespace trailing characters and no standalone closing line follows', async () => {
    const suffixArb = fc.stringMatching(/^[^\r\n]*[^\s\r\n][^\r\n]*$/u);
    await fc.assert(
      fc.property(yamlBlockArb, suffixArb, (yaml, suffix) => {
        const unclosed = `---\n${yaml}\n---${suffix}`;
        expect(splitFrontmatter(unclosed)).toBeNull();
      }),
      propertyOptions(100),
    );
  });

  it('splits cleanly and preserves closingFence verbatim when the closing fence has trailing spaces or tabs', async () => {
    const trailingSpacesArb = fc.stringMatching(/^[ \t]{1,4}$/u);
    await fc.assert(
      fc.property(yamlBlockArb, trailingSpacesArb, bodyArb, eolArb, fc.boolean(), (yaml, spaces, body, eol, trailingNewlineWhenEmpty) => {
        const hasTrailingNewline = body.length > 0 || trailingNewlineWhenEmpty;
        const closingSuffix = hasTrailingNewline ? `${spaces}\n` : spaces;
        const raw = `---${eol}${yaml.replace(/\n/gu, eol)}${eol}---${spaces}${hasTrailingNewline ? eol : ''}${body.replace(/\n/gu, eol)}`;
        const normalizedRaw = raw.replace(/\r\n/gu, '\n');

        const parts = splitFrontmatter(raw);
        expect(parts).not.toBeNull();
        if (!parts) return;

        expect(parts.frontmatter).toBe(yaml);
        expect(parts.closingFence).toBe(`\n---${closingSuffix}`);
        expect(parts.body).toBe(body);
        expect(`---\n${parts.frontmatter}${parts.closingFence}${parts.body}`).toBe(normalizedRaw);
      }),
      propertyOptions(100),
    );
  });
});
