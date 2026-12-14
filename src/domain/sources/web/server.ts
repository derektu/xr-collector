import { CollectorError } from '../../../shared/lib/collector-error.js';
import type {
  FailureClass,
  InputClass,
  ItemRef,
  PacingDeclaration,
  PluginRuntime,
  ProvidedPage,
  RequestContext,
  SourceDefinition,
  UrlCollectingPlugin,
  UrlCollectionDefinition,
} from '../../../shared/sources/source-contract.js';
import { fetchText, FEED_TYPES, looksLikeFeed, readArticle, readPageInfo, type FetchedText, type Refusal } from '../../content/index.js';
import { pageAddress, pageKey, siteHost, trustedCanonical } from './address.js';
import { webDeclaration, webUrlCollection } from './shared.js';

const FAILURES: Readonly<Record<string, FailureClass>> = {
  network_error: 'retry_now',
  rate_limited: 'retry_now',
  page_not_found: 'skip',
  page_refused: 'skip',
  page_too_large: 'skip',
  not_web_page: 'skip',
  no_content: 'skip',
};

export const WEB_PACING: PacingDeclaration = {
  group: 'web',
  label: '網頁',
  waitRangeMs: { min: 1_000, max: 3_000 },
  envVar: 'XR_COLLECTOR_WEB_WAIT_MS',
  cooldown: false,
};

const WEB_COLLECTION = {
  ...webUrlCollection,
  classify(input: string): InputClass {
    const url = pageAddress(input);
    return { kind: 'item', ref: { key: pageKey(url), url, title: null } };
  },
  parseItem(input: string): ItemRef {
    const url = pageAddress(input);
    return { key: pageKey(url), url, title: null };
  },
  classifyFailure: (error: { code: string }): FailureClass => FAILURES[error.code] ?? 'skip',
  pacing: WEB_PACING,
} satisfies UrlCollectionDefinition;

export const webDefinition: SourceDefinition & { urlCollection: UrlCollectionDefinition } = {
  ...webDeclaration,
  urlCollection: WEB_COLLECTION,
  errorStatus: { page_not_found: 422, page_refused: 502, page_too_large: 422, not_web_page: 422, no_content: 422 },
  frontmatter: {
    write: () => ({}),
    read: () => null,
  },
};

export type PageFetcher = (url: string, context: RequestContext) => Promise<FetchedText>;

const BROWSER_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const HTML_TYPES: ReadonlySet<string> = new Set(['text/html', 'application/xhtml+xml']);
const MAX_TITLE_LENGTH = 300;

function sanitizeTitle(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_TITLE_LENGTH ? cleaned.slice(0, MAX_TITLE_LENGTH).trim() : cleaned;
}

function pageRefusal({ reason, status }: Refusal): CollectorError {
  if (reason === 'not_found') return new CollectorError('page_not_found', '找不到這個網頁。');
  if (reason === 'too_large') return new CollectorError('page_too_large', '這個網頁太大，無法讀取。');
  if (reason === 'unsupported_type') return new CollectorError('not_web_page', '這個網址不是網頁。');
  return new CollectorError('page_refused', status === 401 || status === 403
    ? '網站拒絕讀取，可能需要登入。' : `網站拒絕讀取（HTTP ${status}）。`);
}

export function fetchPage(url: string, signal?: AbortSignal): Promise<FetchedText> {
  return fetchText(url, {
    userAgent: BROWSER_USER_AGENT, accept: PAGE_ACCEPT, signal, refused: pageRefusal,
    reads: (mediaType) => mediaType === '' || HTML_TYPES.has(mediaType) || FEED_TYPES.has(mediaType),
  });
}

function isPage(fetched: FetchedText): boolean {
  return !looksLikeFeed(fetched.text) && (fetched.mediaType === '' || HTML_TYPES.has(fetched.mediaType));
}

export function webPlugin(fetcher: PageFetcher): UrlCollectingPlugin {
  return {
    ...webDefinition,
    urlCollection: {
      ...WEB_COLLECTION,

      async previewItem(ref, context) {
        const fetched = await fetcher(ref.url, context);
        if (looksLikeFeed(fetched.text)) return { kind: 'subscription' };
        if (!isPage(fetched)) throw new CollectorError('not_web_page', '這個網址不是網頁。');
        const page = await readPageInfo(fetched.text, fetched.url);
        const url = pageAddress(trustedCanonical(page.canonical, fetched.url));
        return { kind: 'item', ref: { key: pageKey(url), url, title: page.title }, subscribable: page.feeds.length > 0 };
      },

      async captureItem(ref, context) {
        const fetched = await fetcher(ref.url, context);
        if (!isPage(fetched)) throw new CollectorError('not_web_page', '這個網址不是網頁。');
        const article = await readArticle(fetched.text, fetched.url);
        const url = pageAddress(trustedCanonical(article.canonical, fetched.url));
        const host = siteHost(url);
        return {
          key: ref.key,
          sourceUrl: url,
          title: sanitizeTitle(article.title) ?? '無標題',
          publisher: { id: host, name: article.siteName ?? host },
          publishedAt: article.publishedAt,
          bodyMarkdown: article.markdown,
          contentExtent: 'full',
          details: null,
        };
      },

      async captureProvidedHtml(page: ProvidedPage) {
        const submitted = pageAddress(page.url);
        if (looksLikeFeed(page.html)) throw new CollectorError('not_web_page', '這個網址不是網頁。');
        const article = await readArticle(page.html, submitted);
        const url = pageAddress(trustedCanonical(article.canonical, submitted));
        const host = siteHost(url);
        return {
          key: pageKey(url),
          sourceUrl: url,
          title: sanitizeTitle(article.title) ?? sanitizeTitle(page.title) ?? '無標題',
          publisher: { id: host, name: article.siteName ?? host },
          publishedAt: article.publishedAt,
          bodyMarkdown: article.markdown,
          contentExtent: 'full',
          details: null,
        };
      },
    },
  };
}

export function createWebPlugin(runtime: PluginRuntime): UrlCollectingPlugin {
  const gate = runtime.gate(WEB_PACING.group);
  return webPlugin((url, context) =>
    gate.run(context.priority ?? 'background', () => fetchPage(url, context.signal), context.signal));
}
