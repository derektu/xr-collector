// Broken, a collected post loses, changes or reorders the author's words, pictures or links, gets the wrong title,
// or is stored under an ID or address that is not its platform's.
import { describe, expect, it } from 'vitest';
import { socialEntries } from '../../../../src/domain/sources/social/server.js';
import type { PluginRuntime } from '../../../../src/shared/sources/source-contract.js';
import type { PostContent, ProvidedPost } from '../../../../src/shared/sources/post-types.js';

const runtime: PluginRuntime = {
  profilePath: '', env: {}, program: () => '', gate: () => { throw new Error('a social type sends no requests'); },
};

function capture(post: Partial<ProvidedPost> = {}, platform = 'x') {
  return socialEntries[platform]!.create(runtime).capturePost!({
    id: '1900000000000000001', url: 'https://x.com/mori_lab/status/1900000000000000001', author: { name: '森林觀測站', handle: 'Mori_Lab' },
    publishedAt: '2026-12-20T03:00:00.000Z', title: null, parts: [{ text: '今天的觀測' }], quote: null, replyTo: null, complete: true, ...post,
  });
}

const body = (...parts: PostContent[]) => capture({ parts }).bodyMarkdown;
const title = (text: string) => capture({ parts: [{ text }] }).title;

describe('a social post as a document', () => {
  it('keeps identity, author and time, and groups an author by account whatever its letter case', () => {
    expect(capture()).toEqual({
      key: '1900000000000000001', sourceUrl: 'https://x.com/mori_lab/status/1900000000000000001', title: '今天的觀測',
      publisher: { id: 'mori_lab', name: '森林觀測站' }, publishedAt: '2026-12-20T03:00:00.000Z', bodyMarkdown: '今天的觀測', contentExtent: 'full', details: null,
    });
    expect(capture({ author: { name: '讀者', handle: null }, publishedAt: null, complete: false })).toMatchObject({
      publisher: { id: null, name: '讀者' }, publishedAt: null, contentExtent: 'partial',
    });
  });

  it('joins consecutive posts in order, each followed by its own pictures, videos and links, with the quote last and the answered post first', () => {
    const post = capture({
      replyTo: 'https://x.com/other/status/1',
      parts: [
        { text: '第一則 #觀測\n> 換行', images: ['https://img.example.com/1.jpg', 'https://img.example.com/2.jpg?a=(1)&copy;=2'] },
        { text: '第二則', videos: ['https://x.com/mori_lab/status/1900000000000000002'], links: [{ url: 'https://news.example.com/a_b', title: '新聞 [快訊]' }] },
      ],
      quote: {
        author: 'Field_Notes', url: 'https://x.com/field/status/9', text: '原文一\n- 原文二\n\n原文三', images: ['https://img.example.com/q.jpg'],
      },
    });
    expect(post.bodyMarkdown).toBe([
      '回覆：[對方的貼文](https://x.com/other/status/1)',
      '第一則 #觀測\\\n\\> 換行',
      '[圖片 1](https://img.example.com/1.jpg) [圖片 2](https://img.example.com/2.jpg?a=%281%29\\&copy;=2)',
      '第二則',
      '[影片](https://x.com/mori_lab/status/1900000000000000002)',
      '新聞 \\[快訊\\]\\\n<https://news.example.com/a_b>',
      '> Field\\_Notes · [原貼文](https://x.com/field/status/9)\n>\n> 原文一\\\n> \\- 原文二\n>\n> 原文三\n>\n> [圖片](https://img.example.com/q.jpg)',
    ].join('\n\n'));
  });

  it('leaves out a link the text already shows, and keeps one the text only starts like', () => {
    const links = [{ url: 'https://example.com/a', title: null }];
    expect(body({ text: '看 https://example.com/a', links })).toBe('看 <https://example.com/a>');
    expect(body({ text: '看 https://example.com/ab', links })).toBe('看 <https://example.com/ab>\n\n<https://example.com/a>');
  });

  it('names a quote whose author and address are unknown', () => {
    expect(capture({ parts: [{ text: '' }], quote: { author: null, url: null, text: '原文' } }).bodyMarkdown).toBe('> 引用的貼文\n>\n> 原文');
  });

  it('titles a document by the article headline, else the first line with words, else the author', () => {
    expect(capture({ title: ' 年度 \n報告 ' }).title).toBe('年度 報告');
    expect(title('\n  \n#開頭 *重點*\n第二行')).toBe('#開頭 *重點*');
    expect(capture({ parts: [{ text: '', images: ['https://img.example.com/1.jpg'] }, { text: '第二則' }] }).title).toBe('第二則');
    expect(title('字'.repeat(80))).toBe('字'.repeat(80));
    expect(title('🌲'.repeat(81))).toBe(`${'🌲'.repeat(79)}…`);
    expect(title('')).toBe('森林觀測站的貼文');
    expect(capture({ author: { name: 'Mori Lab', handle: null }, parts: [{ text: ' ' }] }).title).toBe('Mori Lab 的貼文');
  });

  it.each([
    ['x', '20', 'https://mobile.twitter.com/a/status/20'],
    ['threads', 'DEaBc_-1234', 'https://www.threads.com/@a/post/DEaBc_-1234'],
    ['facebook', `pfbid${'0aZ'.repeat(20)}`, 'https://www.facebook.com/a/posts/pfbid0aZ'],
    ['facebook', '1234567890', 'https://m.facebook.com/photo/?fbid=1234567890'],
  ])('accepts a %s post with ID %s', (platform, id, url) => {
    expect(capture({ id, url }, platform)).toMatchObject({ key: id, sourceUrl: url });
  });

  it.each([
    ['x', 'abc', 'https://x.com/a/status/1', 'id'],
    ['x', '../../1', 'https://x.com/a/status/1', 'id'],
    ['threads', 'CON', 'https://www.threads.com/@a/post/CON', 'id'],
    ['facebook', 'a'.repeat(161), 'https://www.facebook.com/a/posts/1', 'id'],
    ['x', '123', 'https://x.com.example.com/a/status/123', 'url'],
    ['x', '123', 'https://notx.com/a/status/123', 'url'],
    ['x', '123', 'https://x.com@example.com/a/status/123', 'url'],
    ['facebook', '12345', 'https://www.threads.com/@a/post/12345', 'url'],
  ])('refuses a %s post %s at %s, naming only the field', (platform, id, url, field) => {
    expect(() => capture({ id, url }, platform)).toThrow(expect.objectContaining({
      code: 'invalid_request', message: expect.stringMatching(new RegExp(`^${field} 不是 [^/]+。$`, 'u')),
    }));
  });
});
