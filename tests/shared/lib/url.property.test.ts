// Broken, trimUrlsToPath leaks URL credentials, query secrets, or fragments into logs and errors, or strips surrounding text and trailing punctuation.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { trimUrlsToPath } from '../../../src/shared/lib/url.js';
import { propertyOptions } from '../../support/property.js';

const schemeArb = fc.constantFrom('http', 'https', 'ftp', 'ws', 'wss', 'custom+app-1');

const hostArb = fc.oneof(
  fc
    .tuple(
      fc.integer({ min: 1, max: 254 }),
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 1, max: 254 }),
    )
    .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`),
  fc.constantFrom('example.com', 'api.service.local', 'sub-1.host.io', 'localhost'),
);

const portArb = fc.option(fc.integer({ min: 1, max: 65535 }).map((port) => `:${port}`), { nil: '' });

const pathSegmentArb = fc.constantFrom(
  'v1', 'items', 'docs', '@handle', '資料', '報表-2026', 'café', '日本語', 'a_b', 'index.html', '2026',
);

const pathArb = fc
  .array(pathSegmentArb, { minLength: 0, maxLength: 4 })
  .map((segments) => (segments.length === 0 ? '' : `/${segments.join('/')}`));

const trailingPunctArb = fc.constantFrom('', '.', ',', ':', ';', '!', '?', ')', ']', ').', '?!');

const separatorArb = fc.constantFrom(
  ' ', '  ', '\n', '，', '。', '（', '）', '、', '「', '」', '　', '"', "'", '<', '>',
);

const leadingGlueArb = fc.constantFrom(' ', '（', '「', '：', '\n', '"', '<');

const surroundingTextArb = fc
  .array(
    fc.constantFrom(
      '請求失敗', '下載', 'error', 'status=500', '來源', '重試', ' ', '，', '。', '（', '）', '：', '「', '」', '\n',
    ),
    { minLength: 0, maxLength: 5 },
  )
  .map((parts) => parts.join(''));

const secretTokenArb = fc.stringMatching(/^[a-z0-9]{6,12}$/u);

const urlSpecArb = fc.record({
  scheme: schemeArb,
  atCount: fc.integer({ min: 0, max: 3 }),
  userSecret: secretTokenArb,
  passSecret: secretTokenArb,
  host: hostArb,
  port: portArb,
  path: pathArb,
  hasQuery: fc.boolean(),
  querySecret: secretTokenArb,
  hasFragment: fc.boolean(),
  fragmentSecret: secretTokenArb,
  trailingPunct: trailingPunctArb,
});

describe('trimUrlsToPath properties', () => {
  it('strips userinfo, query and fragment secrets while preserving scheme, host, port, path, trailing punctuation and surrounding text', async () => {
    const scenarioArb = fc.tuple(
      surroundingTextArb,
      leadingGlueArb,
      fc.array(fc.tuple(urlSpecArb, separatorArb, surroundingTextArb, leadingGlueArb), { minLength: 1, maxLength: 4 }),
    );

    await fc.assert(
      fc.property(scenarioArb, ([lead, leadGlue, items]) => {
        const secrets: string[] = [];
        let input = lead.length > 0 ? `${lead}${leadGlue}` : '';
        let expected = input;

        items.forEach(([spec, sep, tail, nextGlue], idx) => {
          const uSecret = `USERSEC${idx}${spec.userSecret}`;
          const pSecret = `PASSSEC${idx}${spec.passSecret}`;
          const qSecret = `QUERYSEC${idx}${spec.querySecret}`;
          const fSecret = `FRAGSEC${idx}${spec.fragmentSecret}`;

          const userInfo =
            spec.atCount === 0
              ? ''
              : `${uSecret}:${pSecret}${'@extra'.repeat(spec.atCount - 1)}@`;
          const query = spec.hasQuery ? `?key=${qSecret}&token=${qSecret}` : '';
          const fragment = spec.hasFragment ? `#${fSecret}` : '';

          if (spec.atCount > 0) {
            secrets.push(uSecret, pSecret);
          }
          if (spec.hasQuery) secrets.push(qSecret);
          if (spec.hasFragment) secrets.push(fSecret);

          const fullUrl = `${spec.scheme}://${userInfo}${spec.host}${spec.port}${spec.path}${query}${fragment}${spec.trailingPunct}`;
          const trimmedUrl = `${spec.scheme}://${spec.host}${spec.port}${spec.path}${spec.trailingPunct}`;
          const after = `${sep}${tail}${idx < items.length - 1 ? nextGlue : ''}`;

          input += `${fullUrl}${after}`;
          expected += `${trimmedUrl}${after}`;
        });

        const actual = trimUrlsToPath(input);
        expect(actual).toBe(expected);
        expect(trimUrlsToPath(actual)).toBe(actual);
        for (const secret of secrets) {
          expect(actual).not.toContain(secret);
        }
      }),
      propertyOptions(150),
    );
  });

  it('is idempotent on arbitrary text and returns text without :// unchanged', async () => {
    const arbitraryTextArb = fc.oneof(
      fc.string({ minLength: 0, maxLength: 120 }),
      fc
        .array(
          fc.constantFrom(
            'https://a:b@example.com/p?k=1#f',
            'http://u@v@127.0.0.1:8080/中文/@handle?x=y.',
            '普通文字：沒有協定，只有冒號和斜線 /a/b',
            'file://local/path?a=1',
            '（', '）', ' ', '\n',
          ),
          { minLength: 0, maxLength: 6 },
        )
        .map((parts) => parts.join('')),
    );

    await fc.assert(
      fc.property(arbitraryTextArb, (text) => {
        const once = trimUrlsToPath(text);
        expect(trimUrlsToPath(once)).toBe(once);
        if (!text.includes('://')) {
          expect(once).toBe(text);
        }
      }),
      propertyOptions(150),
    );
  });
});
