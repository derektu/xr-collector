import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local web server of synthetic feeds and pages for RSS tests. Each path answers with the route
 * the test sets: a status, a body and a content type, optionally after a delay. Requests to paths
 * without a route answer 404. Every request is counted by path.
 */
export interface Route {
  status?: number;
  body: string | Uint8Array;
  contentType?: string;
  delayMs?: number;
}

export class SyntheticFeeds {
  readonly routes = new Map<string, Route>();
  readonly requests = new Map<string, number>();
  private constructor(private readonly server: Server, readonly origin: string) {}

  static async start(): Promise<SyntheticFeeds> {
    let feeds!: SyntheticFeeds;
    const server = createServer((request, response) => {
      const key = new URL(request.url ?? '/', feeds.origin).pathname;
      const route = feeds.routes.get(key);
      feeds.requests.set(key, (feeds.requests.get(key) ?? 0) + 1);
      const answer = () => {
        if (!route) {
          response.writeHead(404).end('not found');
          return;
        }
        response.writeHead(route.status ?? 200, { 'content-type': route.contentType ?? 'application/rss+xml; charset=utf-8' }).end(route.body);
      };
      if (route?.delayMs) setTimeout(answer, route.delayMs);
      else answer();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    feeds = new SyntheticFeeds(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return feeds;
  }

  url(pathname: string): string {
    return `${this.origin}${pathname}`;
  }

  set(pathname: string, route: Route): void {
    this.routes.set(pathname, route);
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export interface SyntheticArticle {
  title: string;
  link?: string;
  guid?: string;
  publishedAt?: Date | null;
  /** Full content: `content:encoded` in RSS, `content` in Atom. */
  content?: string;
  /** Summary: `description` in RSS, `summary` in Atom. */
  summary?: string;
}

const escape = (value: string) => value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

/** An RSS 2.0 document. Bodies go in CDATA sections; titles are escaped. */
export function rss2(title: string, articles: SyntheticArticle[]): string {
  const items = articles.map((article) => [
    '<item>',
    `<title>${escape(article.title)}</title>`,
    article.link ? `<link>${escape(article.link)}</link>` : '',
    article.guid ? `<guid isPermaLink="false">${escape(article.guid)}</guid>` : '',
    article.publishedAt ? `<pubDate>${article.publishedAt.toUTCString()}</pubDate>` : '',
    article.summary !== undefined ? `<description>${escape(article.summary)}</description>` : '',
    article.content !== undefined ? `<content:encoded><![CDATA[${article.content}]]></content:encoded>` : '',
    '</item>',
  ].join('')).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
<title>${escape(title)}</title><link>https://example.com/</link>
${items}
</channel></rss>`;
}

/** An Atom document with `xml:base` set to `base` when given; bodies are `html` text constructs. */
export function atom(title: string, articles: SyntheticArticle[], base?: string): string {
  const entries = articles.map((article) => [
    '<entry>',
    `<title>${escape(article.title)}</title>`,
    article.guid ? `<id>${escape(article.guid)}</id>` : '',
    article.link ? `<link rel="alternate" href="${escape(article.link)}"/>` : '',
    article.publishedAt ? `<updated>${article.publishedAt.toISOString()}</updated>` : '',
    article.summary !== undefined ? `<summary type="html">${escape(article.summary)}</summary>` : '',
    article.content !== undefined ? `<content type="html">${escape(article.content)}</content>` : '',
    '</entry>',
  ].join('')).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"${base ? ` xml:base="${escape(base)}"` : ''}><title>${escape(title)}</title>
${entries}
</feed>`;
}

/** A web page that announces `feeds` with `<link rel="alternate">`, by their (possibly relative) addresses. */
export function page(title: string, feeds: Array<{ href: string; type?: string }>): string {
  const links = feeds.map((feed) => `<link rel="alternate" type="${feed.type ?? 'application/rss+xml'}" href="${escape(feed.href)}">`).join('');
  return `<!doctype html><html><head><title>${escape(title)}</title>${links}</head><body><p>${escape(title)}</p></body></html>`;
}

export interface SyntheticWebArticle {
  title: string;
  /** `og:site_name`; absent leaves the page without a site name. */
  siteName?: string;
  /** `article:published_time`. */
  publishedAt?: Date;
  /** `<link rel="canonical">`, possibly relative. */
  canonical?: string;
  /** Feeds the page announces, as `page` takes them. */
  feeds?: Array<{ href: string; type?: string }>;
  paragraphs: string[];
}

/**
 * An article page in the usual shape: metadata in `<meta>` tags, the body in `<article>` between a
 * navigation bar, an aside and a footer that are not part of it.
 */
export function webArticle(article: SyntheticWebArticle): string {
  const head = [
    `<title>${escape(article.title)}${article.siteName ? ` | ${escape(article.siteName)}` : ''}</title>`,
    article.siteName ? `<meta property="og:site_name" content="${escape(article.siteName)}">` : '',
    article.publishedAt ? `<meta property="article:published_time" content="${article.publishedAt.toISOString()}">` : '',
    article.canonical ? `<link rel="canonical" href="${escape(article.canonical)}">` : '',
    ...(article.feeds ?? []).map((feed) => `<link rel="alternate" type="${feed.type ?? 'application/rss+xml'}" href="${escape(feed.href)}">`),
  ].join('');
  const body = article.paragraphs.map((paragraph) => `<p>${escape(paragraph)}</p>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>`
    + '<nav><a href="/">首頁</a> <a href="/news">新聞</a> <a href="/about">關於我們</a></nav>'
    + `<article><h1>${escape(article.title)}</h1>${body}</article>`
    + '<aside><p>熱門文章：其他網站的推薦連結</p></aside><footer><p>© 合成網站</p></footer></body></html>';
}

/**
 * An article whose title, site and publish time are only in schema.org JSON-LD, and whose body is
 * paragraphs of plain `div`s nested several levels deep, with no `<article>` or `<p>`.
 */
export function jsonLdArticle(article: { headline: string; publisher: string; publishedAt: Date; paragraphs: string[] }): string {
  const data = {
    '@context': 'https://schema.org', '@type': 'NewsArticle', headline: article.headline,
    datePublished: article.publishedAt.toISOString(), publisher: { '@type': 'Organization', name: article.publisher },
  };
  const body = article.paragraphs.map((paragraph) => `<div><div>${escape(paragraph)}</div></div>`).join('');
  return '<!doctype html><html><head><meta charset="utf-8"><title>untitled</title>'
    + `<script type="application/ld+json">${JSON.stringify(data)}</script></head><body>`
    + '<div class="menu"><a href="/">首頁</a></div>'
    + `<div class="wrap"><div class="main"><div class="content">${body}</div></div></div></body></html>`;
}

/** A page of navigation links only, with no body text. */
export function navigationPage(title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title></head><body>`
    + '<nav><ul><li><a href="/a">分類甲</a></li><li><a href="/b">分類乙</a></li><li><a href="/c">分類丙</a></li></ul></nav>'
    + '<footer><a href="/privacy">隱私權</a></footer></body></html>';
}

/** `count` paragraphs of about 60 characters each, numbered after `topic`. */
export function paragraphsAbout(topic: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    `${topic}第 ${index + 1} 段：這是驗證用的合成正文，內容夠長，讓擷取器能把它認成文章主體，並轉成 Markdown 保存下來。`);
}
