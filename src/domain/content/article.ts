import { resolveUrl } from '../../shared/lib/url.js';
import { Readability } from '@mozilla/readability';
import { toHtml } from 'hast-util-to-html';
import { parseHTML } from 'linkedom';
import rehypeParse from 'rehype-parse';
import { unified } from 'unified';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { publishedInstant } from '../../shared/documents/published.js';
import { findFeedLinks } from './feeds.js';
import { linkedArticle, type LinkedArticle } from './linked-data.js';
import { htmlToMarkdown, htmlToText } from './markdown.js';

export interface PageInfo {
  title: string | null;
  siteName: string | null;
  publishedAt: string | null;
  /** The page's own `rel="canonical"` address, resolved but not checked. */
  canonical: string | null;
  feeds: string[];
}

export interface Article extends PageInfo {
  markdown: string;
}

const MIN_ARTICLE_CHARACTERS = 200;

export async function readPageInfo(html: string, url: string): Promise<PageInfo> {
  return extract(html, url).info;
}

export async function readArticle(html: string, url: string): Promise<Article> {
  const { info, content, linked } = extract(html, url);
  if (isArticleLength(htmlToText(content))) {
    return { ...info, markdown: withoutLeadingTitle(await htmlToMarkdown(content, url), info.title) };
  }
  if (linked.body && isArticleLength(linked.body)) return { ...info, markdown: plainParagraphs(linked.body) };
  throw new CollectorError('no_content', '這個網頁找不到正文。');
}

interface Extracted {
  info: PageInfo;
  content: string;
  linked: LinkedArticle;
}

function extract(html: string, url: string): Extracted {
  try {
    return extractFrom(html, url);
  } catch (error) {
    if (error instanceof RangeError) throw new CollectorError('no_content', '這個網頁的結構太深，無法讀取。');
    throw error;
  }
}

function extractFrom(html: string, url: string): Extracted {
  const document = parsedDocument(html);
  const canonical = absolute(document.querySelector('link[rel~="canonical"]')?.getAttribute('href'), url);
  const linked = linkedArticle(document);
  const parsed = new Readability(document).parse();
  const instant = publishedInstant(parsed?.publishedTime?.trim() || linked.published);
  const siteName = parsed?.siteName?.trim() || linked.publisher;
  const title = parsed?.title?.trim() || linked.headline;
  return {
    info: {
      title: title && siteName ? titleWithoutSite(title, siteName) : title,
      siteName,
      publishedAt: instant === null ? null : new Date(instant).toISOString(),
      canonical,
      feeds: findFeedLinks(html, url),
    },
    content: parsed?.content ?? '',
    linked,
  };
}

function isArticleLength(text: string): boolean {
  return text.replace(/\s+/gu, '').length >= MIN_ARTICLE_CHARACTERS;
}

function plainParagraphs(text: string): string {
  return text.split(/\n+/u).map((line) => line.trim()).filter(Boolean).join('\n\n');
}

const TITLE_SITE_SEPARATOR = '(?:\\s*[|｜–—·]\\s*|\\s+[-/]\\s+)';

function titleWithoutSite(title: string, site: string): string {
  const name = site.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const trimmed = title
    .replace(new RegExp(`${TITLE_SITE_SEPARATOR}${name}\\s*$`, 'u'), '')
    .replace(new RegExp(`^\\s*${name}${TITLE_SITE_SEPARATOR}`, 'u'), '')
    .trim();
  return trimmed || title;
}

/** Removes a leading Markdown heading when it repeats `title`. */
export function withoutLeadingTitle(markdown: string, title: string | null): string {
  const [first, ...rest] = markdown.split('\n\n');
  const heading = first?.match(/^#{1,6}\s+(.+)$/u)?.[1]?.trim();
  return title && heading === title ? rest.join('\n\n') : markdown;
}

// External: linkedom builds its tree as the markup comes and does not move elements that a page puts between
// </head> and <body> into the body, as the HTML parsing algorithm does; it then has an empty body of its own.
// rehype-parse follows that algorithm (parse5), so its serialization gives linkedom a regular document.
// https://html.spec.whatwg.org/multipage/parsing.html#the-after-head-insertion-mode
function parsedDocument(html: string): Document {
  const regular = toHtml(unified().use(rehypeParse).parse(html));
  return parseHTML(regular).document;
}

function absolute(value: string | null | undefined, base: string): string | null {
  return resolveUrl(value, base);
}
