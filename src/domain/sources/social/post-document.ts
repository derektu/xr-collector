import { escapeMarkdownText, sanitizeTitle } from '../../../shared/documents/document-text.js';
import { limitText } from '../../../shared/lib/text.js';
import { mapUrls } from '../../../shared/lib/url.js';
import type { PostContent, PostLink, ProvidedPost, QuotedPost } from '../../../shared/sources/post-types.js';
import type { CapturedItem } from '../../../shared/sources/source-contract.js';

const TITLE_CHARACTERS = 80;

export function postDocument(post: ProvidedPost): CapturedItem {
  return {
    key: post.id,
    sourceUrl: post.url,
    title: postTitle(post),
    publisher: { id: post.author.handle?.toLowerCase() ?? null, name: post.author.name },
    publishedAt: post.publishedAt,
    bodyMarkdown: [
      ...(post.replyTo ? [`回覆：${link('對方的貼文', post.replyTo)}`] : []),
      ...post.parts.flatMap(contentBlocks),
      ...(post.quote ? [quotation(post.quote)] : []),
    ].join('\n\n'),
    contentExtent: post.complete ? 'full' : 'partial',
    details: null,
  };
}

function postTitle({ title, parts, author }: ProvidedPost): string {
  const headline = sanitizeTitle(title);
  if (headline) return headline;
  for (const line of parts.flatMap((part) => part.text.split(/[\r\n]+/u))) {
    const words = sanitizeTitle(line, line.length);
    if (words) return limitText(words, TITLE_CHARACTERS, 'head');
  }
  return `${author.name}${/[A-Za-z0-9]$/u.test(author.name) ? ' ' : ''}的貼文`;
}

function contentBlocks({ text, images = [], videos = [], links = [] }: PostContent): string[] {
  const inText = addressesIn(text);
  return [
    escapeMarkdownText(text),
    [...mediaLinks('圖片', images), ...mediaLinks('影片', videos)].join(' '),
    ...links.filter(({ url }) => !inText.has(url)).map(linkCard),
  ].filter((block) => block !== '');
}

function addressesIn(text: string): Set<string> {
  const addresses = new Set<string>();
  mapUrls(text, (url) => {
    if (URL.canParse(url)) addresses.add(new URL(url).href);
    return url;
  });
  return addresses;
}

function mediaLinks(noun: string, urls: readonly string[]): string[] {
  return urls.map((url, index) => link(urls.length > 1 ? `${noun} ${index + 1}` : noun, url));
}

function linkCard({ url, title }: PostLink): string {
  const headline = sanitizeTitle(title);
  return headline ? `${escapeMarkdownText(headline)}\\\n<${url}>` : `<${url}>`;
}

function quotation(quote: QuotedPost): string {
  const author = escapeMarkdownText(quote.author ?? '引用的貼文');
  const heading = quote.url ? `${author} · ${link('原貼文', quote.url)}` : author;
  return [heading, ...contentBlocks(quote)].join('\n\n').split('\n').map((line) => line ? `> ${line}` : '>').join('\n');
}

function link(label: string, url: string): string {
  return `[${label}](${url.replace(/[()\\]/gu, encodeCharacter).replace(/&(?=#?\w+;)/gu, '\\&')})`;
}

function encodeCharacter(character: string): string {
  return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
}
