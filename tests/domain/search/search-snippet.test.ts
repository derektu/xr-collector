// Broken, a search hit shows a piece of a picture or link address instead of the words around the match.
import { describe, expect, it } from 'vitest';
import { defaultNormalizer } from '../../../src/domain/search/search-normalization.js';
import { searchSnippet } from '../../../src/domain/search/search-snippet.js';

const ADDRESS = `https://img.example.com/v/t39/480_n.jpg?stp=dst-jpg&token=${'Ab3_xY-9'.repeat(40)}&oe=6A0B`;

function snippetOf(body: string, query: string): string {
  return searchSnippet(body, defaultNormalizer.normalize(body), { fragments: [defaultNormalizer.normalize(query)], terms: [] }, defaultNormalizer);
}

describe('searchSnippet around links', () => {
  it('spends its length on words when long picture addresses stand before and after the match', () => {
    const body = `湖邊的早晨\n\n[圖片 1](${ADDRESS}) [圖片 2](${ADDRESS})\n\n木屋圖書館今天開門\n\n[圖片](${ADDRESS})\n\n[影片](${ADDRESS})\n\n晚上再見`;
    expect(snippetOf(body, '圖書館')).toBe('湖邊的早晨\n\n圖片 1 圖片 2\n\n木屋<mark>圖書館</mark>今天開門\n\n圖片\n\n影片\n\n晚上再見');
  });

  it.each([
    ['a title', `[館藏](${ADDRESS} "封面 (1)")`, '館藏'],
    ['parentheses', '[館藏](https://example.com/a_(b)_c)', '館藏'],
    ['brackets in the label', `[館 [新] 藏](${ADDRESS})`, '[館 [新] 藏'],
    ['a picture as the label', `[![館藏](${ADDRESS})](${ADDRESS})`, '館藏'],
    ['a relative path', '[館藏](../files/a.md)', '館藏'],
  ])('leaves out a destination with %s', (_case, link, shown) => {
    expect(snippetOf(`開門 ${link} 之後`, '開門')).toBe(`<mark>開門</mark> ${shown} 之後`);
  });

  it('shows the start of the body when only a destination matches, and the words when both do', () => {
    const picture = `[圖片](${ADDRESS})`;
    expect(snippetOf(`早安\n\n${picture}`, 'example')).toBe('早安\n\n圖片');
    expect(snippetOf(`早安\n\n${`${picture}\n\n`.repeat(30)}an example here`, 'example')).toContain('an <mark>example</mark> here');
  });

  it('leaves out an address written in the text rather than cutting it, and shows it whole when it holds the match', () => {
    const body = `早安 <${ADDRESS}> 木屋圖書館今天開門 <${ADDRESS}> 晚上再見`;
    expect(snippetOf(body, '圖書館')).toBe('… 木屋<mark>圖書館</mark>今天開門 …');
    expect(snippetOf(body, 'img.example')).toContain(`<https://<mark>img.example</mark>${ADDRESS.slice('https://img.example'.length)}>`);
  });

  it('keeps words in full-width brackets, which normalize to link syntax', () => {
    expect(snippetOf('開門［註］（週一休館）', '休館')).toBe('開門［註］（週一<mark>休館</mark>）');
  });
});
