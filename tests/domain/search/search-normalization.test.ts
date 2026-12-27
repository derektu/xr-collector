// Broken, a search misses a document written in full-width forms, another case, Traditional/Simplified variants or character-folding supplements, or marks the wrong span in the snippet.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createNormalizer,
  defaultNormalizer,
  parseCharVariants,
  stripComment,
} from '../../../src/domain/search/search-normalization.js';
import { searchSnippet } from '../../../src/domain/search/search-snippet.js';

describe('search text normalization', () => {
  it.each([
    ['full-width ASCII and digits become half-width lowercase', 'ＡＩ CoWoS ００５０ ①', 'ai cowos 0050 1'],
    ['Traditional and Taiwan variants fold character-by-character to a shared key', '台積電 設備 臺灣 洗手臺 洗手檯 吧臺 吧台 櫃檯 櫃台 後臺面板 電臺面試 裡頭 裏頭 發布 發佈', '台积电 设备 台湾 洗手台 洗手台 吧台 吧台 柜台 柜台 后台面板 电台面试 里头 里头 发布 发布'],
    ['multiple Traditional characters sharing a Simplified form fold to the same key', '發展 頭髮 乾燥 幹部 一隻 颱風', '发展 头发 干燥 干部 一只 台风'],
    ['regional vocabulary is not replaced across regions', '服務器 軟件 伺服器 軟體', '服务器 软件 伺服器 软体'],
    ['punctuation, emoji and accents are preserved while whitespace collapses', ' Café—AI🙂\u3000\nX ', 'café—ai🙂 x'],
    ['whitespace runs collapse to a single ASCII space and trim edges', '　台\t\n積電 ', '台 积电'],
  ] as const)('%s', (_rule, original, expected) => {
    expect(defaultNormalizer.normalize(original)).toBe(expected);
    expect(defaultNormalizer.normalize(expected)).toBe(expected);
  });

  it('folds characters without phrase context so pure Traditional text never misses across word boundaries', () => {
    for (const [sentence, fragment] of [
      ['歐盟宣布對俄制裁新方案', '制裁'],
      ['主管機關核發的核准函已送達', '核准'],
      ['季線支撐帶動股價拉升至新高', '升至'],
      ['該條款只有單邊適用條件', '只有'],
      ['飯店整修洗手臺與吧臺及櫃檯', '洗手台'],
      ['飯店整修洗手臺與吧臺及櫃檯', '吧台'],
      ['飯店整修洗手臺與吧臺及櫃檯', '櫃台'],
      ['檢查後臺面板與電臺面試通知', '後台'],
      ['檢查後臺面板與電臺面試通知', '電台'],
    ] as const) {
      expect(defaultNormalizer.normalize(sentence), `${sentence} -> ${fragment}`)
        .toContain(defaultNormalizer.normalize(fragment));
    }
  });

  it('is 100% idempotent across all CJK Unified Ideographs', () => {
    for (let code = 0x4e00; code <= 0x9fff; code += 1) {
      const ch = String.fromCodePoint(code);
      const once = defaultNormalizer.normalize(ch);
      expect(defaultNormalizer.normalize(once)).toBe(once);
    }
  });

  it('produces identical text between normalize and normalizeWithMap and maps UTF-16 spans back to original', () => {
    for (const text of ['㍿ ﷺ ﬁ 頭发\r\n臺风 👨‍👩‍👧 e\u0301 ｶﾞ', '洗手臺 着手 里面', '  ＡＩ\tCoWoS\n００５０ ① 臺灣 台积电  ']) {
      expect(defaultNormalizer.normalizeWithMap(text).text).toBe(defaultNormalizer.normalize(text));
    }

    const original = '前文 ＡＩ、頭髮與㍿。';
    const mapped = defaultNormalizer.normalizeWithMap(original);
    expect(mapped.text).toBe('前文 ai、头发与株式会社。');
    for (const [found, expected] of [['ai', 'ＡＩ'], ['发', '髮'], ['会社', '㍿']] as const) {
      const at = mapped.text.indexOf(found);
      const { start, end } = mapped.originalRange(at, at + found.length);
      expect(original.slice(start, end)).toBe(expected);
    }
  });

  it('records the installed opencc-js version and folding table hash in normalizer.id', () => {
    const { version } = JSON.parse(readFileSync('node_modules/opencc-js/package.json', 'utf8')) as { version: string };
    expect(defaultNormalizer.id).toContain(`opencc-js@${version}/`);
  });

  it('strips line-start and whitespace-preceded # comments while preserving # inside words', () => {
    expect(stripComment('# full line')).toBe('');
    expect(stripComment('C# 50 # language')).toBe('C# 50');
    expect(stripComment('衞 衛 # inline')).toBe('衞 衛');
  });

  it('parses external char variants with comments and merges them transitively with OpenCC', () => {
    const pairs = parseCharVariants('# 整行註解\n衞 衛 # 行尾註解\n瞭 了\n甦 苏\n藉 借\n');
    const custom = createNormalizer(pairs);
    expect(custom.normalize('衞星 瞭解 復甦 藉口')).toBe(custom.normalize('卫星 了解 复苏 借口'));
    expect(custom.id).not.toBe(defaultNormalizer.id);
  });

  it('rejects malformed, non-Han, self-mapped, duplicate and conflicting char variants', () => {
    expect(() => parseCharVariants('甲 Ａ\n')).toThrow(/line 1/u);
    expect(() => parseCharVariants('台灣 台湾\n')).toThrow(/line 1/u);
    expect(() => parseCharVariants('台 台\n')).toThrow(/line 1/u);
    expect(() => parseCharVariants('臺 甲\n臺 乙\n')).toThrow(/line 2/u);
    expect(() => parseCharVariants('只有一欄\n')).toThrow(/line 1/u);
    expect(() => createNormalizer([['甲', 'Ａ']])).toThrow(/single Han/u);
    expect(() => createNormalizer([['台', '台']])).toThrow(/itself/u);
    expect(() => createNormalizer([['臺', '甲'], ['台', '乙']])).toThrow(/conflict/u);
  });
});

describe('original search snippets', () => {
  it('highlights the original characters instead of leaking normalized index text', () => {
    const body = '前文 ＡＩ 與台积电，還有🙂與 <script>alert(1)</script>。';
    const normalized = defaultNormalizer.normalize(body);
    const snippet = searchSnippet(body, normalized, { fragments: [defaultNormalizer.normalize('台積電')], terms: [] }, defaultNormalizer);
    expect(snippet).toContain('<mark>台积电</mark>');
    expect(snippet).toContain('ＡＩ');
    expect(snippet).toContain('🙂');
    expect(snippet).toContain('<script>alert(1)</script>');
    expect(snippet).not.toContain('台積電');
  });

  it('does not split surrogate pairs at crop boundaries', () => {
    const body = `${'a'.repeat(20)}🙂${'a'.repeat(58)} target ${'b'.repeat(112)}🙂${'b'.repeat(40)}`;
    const normalized = defaultNormalizer.normalize(body);
    const snippet = searchSnippet(body, normalized, { fragments: [], terms: [{ term: 'target', prefix: false }] }, defaultNormalizer);
    expect(snippet).toMatch(/^…🙂/u);
    expect(snippet).toMatch(/🙂…$/u);
    expect(snippet).toContain('<mark>target</mark>');
    expect(snippet).not.toContain('\uFFFD');

    const adjacent = `${'a'.repeat(80)}🙂target ${'b'.repeat(180)}`;
    const adjacentSnippet = searchSnippet(
      adjacent,
      defaultNormalizer.normalize(adjacent),
      { fragments: [], terms: [{ term: 'target', prefix: false }] },
      defaultNormalizer,
    );
    expect(adjacentSnippet).toContain('🙂<mark>target</mark>');
    expect(adjacentSnippet).not.toContain('\uFFFD');
  });

  it('highlights matches spanning long whitespace across the 2,000-character chunk boundary', () => {
    const body = `${'甲'.repeat(1999)}計${' '.repeat(100)}畫結束`;
    const normalized = defaultNormalizer.normalize(body);
    const snippet = searchSnippet(body, normalized, { fragments: [defaultNormalizer.normalize('計 畫')], terms: [] }, defaultNormalizer);
    expect(snippet).toContain(`<mark>計${' '.repeat(100)}畫</mark>`);
  });
});
