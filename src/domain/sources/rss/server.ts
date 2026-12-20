import { createHash } from 'node:crypto';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { isHttpUrl } from '../../../shared/lib/url.js';
import type {
  FailureClass,
  ListedItem,
  PacingDeclaration,
  PluginRuntime,
  RequestContext,
  SubscribingDefinition,
  SubscribingPlugin,
  SubscriptionDefinition,
  SubscriptionPlugin,
  SubscriptionTarget,
  UrlCollectionDefinition,
} from '../../../shared/sources/source-contract.js';
import { fetchText, findFeedLinks, htmlToMarkdown, looksLikeFeed, type FetchedText, type Refusal } from '../../content/index.js';
import { type Feed, type FeedEntry, parseFeed } from './feed.js';
import type { RssSettings } from './settings.js';
import { rssDeclaration, rssUrlCollection } from './shared.js';

const FAILURES: Readonly<Record<string, FailureClass>> = {
  network_error: 'retry_now',
  rate_limited: 'retry_next_check',
  feed_not_found: 'retry_next_check',
  feed_invalid: 'retry_next_check',
  feed_unavailable: 'retry_next_check',
  article_missing: 'retry_next_check',
};

export const RSS_PACING = {
  group: 'rss',
  label: 'RSS',
  waitRangeMs: { min: 1_000, max: 3_000 },
  envVar: 'XR_COLLECTOR_RSS_WAIT_MS',
  cooldown: false,
} satisfies PacingDeclaration;

const RSS_SUBSCRIPTION: SubscriptionDefinition<RssSettings> = {
  ...rssUrlCollection.subscription,
  storage: {
    subscriptionsFile: 'settings/rss-subscriptions.json',
    version: 2,
    listKey: 'subscriptions',
    outOfRangeKeyField: 'articleKey',
    description: 'RSS subscription',
  },
};

const RSS_COLLECTION: UrlCollectionDefinition<RssSettings> & { subscription: SubscriptionDefinition<RssSettings> } = {
  ...rssUrlCollection,
  classify(input) {
    let url: URL;
    try {
      url = new URL(input.trim());
    } catch {
      throw new CollectorError('invalid_url', '請輸入有效的網址。');
    }
    if (!isHttpUrl(url)) throw new CollectorError('unsupported_url', '只支援 http 或 https 網址。');
    url.hash = '';
    return { kind: 'subscription', url: url.href };
  },
  parseItem() {
    throw new CollectorError('invalid_url', 'RSS 文章只能透過訂閱收集。');
  },
  classifyFailure: (error) => FAILURES[error.code] ?? 'skip',
  pacing: RSS_PACING,
  subscription: RSS_SUBSCRIPTION,
};

export const rssDefinition: SubscribingDefinition<RssSettings> = {
  ...rssDeclaration,
  errorStatus: { feed_not_found: 422, feed_invalid: 422, feed_unavailable: 502, article_missing: 422 },
  urlCollection: RSS_COLLECTION,
  frontmatter: {
    write: () => ({}),
    read: () => null,
  },
};

export type FeedFetcher = (url: string, context: RequestContext) => Promise<FetchedText>;

const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5';

function feedRefusal({ reason, status }: Refusal): CollectorError {
  if (reason === 'not_found') return new CollectorError('feed_not_found', '找不到這個 feed。');
  if (reason === 'too_large') return new CollectorError('feed_unavailable', '這個網址的內容太大，無法讀取。');
  return new CollectorError('feed_unavailable', `網站拒絕讀取（HTTP ${status}）。`);
}

export function fetchFeed(url: string, signal?: AbortSignal): Promise<FetchedText> {
  return fetchText(url, { userAgent: 'XR-Collector (RSS reader)', accept: FEED_ACCEPT, signal, refused: feedRefusal });
}

export const FEED_CACHE_MS = 10 * 60_000;

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function subscriptionId(feedUrl: string): string {
  return shortHash(feedUrl);
}

export function articleKey(subscription: string, entry: Pick<FeedEntry, 'identity'>): string {
  return shortHash(`${subscription}\n${entry.identity}`);
}

interface ReadFeed {
  feed: Feed;
  at: number;
  entries: Map<string, FeedEntry>;
}

export function rssPlugin(fetcher: FeedFetcher, options: { now?: () => number } = {}): SubscribingPlugin<RssSettings> {
  const now = options.now ?? Date.now;
  const read = new Map<string, ReadFeed>();
  const reading = new Map<string, Promise<ReadFeed>>();

  const remember = (id: string, feed: Feed): ReadFeed => {
    const entries = new Map(feed.entries.map((entry) => [articleKey(id, entry), entry]));
    const value = { feed, at: now(), entries };
    for (const [kept, earlier] of read) if (value.at - earlier.at > FEED_CACHE_MS) read.delete(kept);
    read.set(id, value);
    return value;
  };

  const readFeed = (target: SubscriptionTarget, context: RequestContext): Promise<ReadFeed> => {
    const running = reading.get(target.id);
    if (running) return running;
    const work = (async () => {
      const fetched = await fetcher(target.url, context);
      return remember(target.id, parseFeed(fetched.text, fetched.url));
    })().finally(() => reading.delete(target.id));
    reading.set(target.id, work);
    return work;
  };

  const subscription: SubscriptionPlugin<RssSettings> = {
    ...RSS_SUBSCRIPTION,

    async resolveTarget(url, context) {
      let fetched = await fetcher(url, context);
      if (!looksLikeFeed(fetched.text)) {
        const announced = findFeedLinks(fetched.text, fetched.url)[0];
        if (!announced) throw new CollectorError('invalid_subscription', '這個網址沒有 RSS feed。');
        fetched = await fetcher(announced, context);
        if (!looksLikeFeed(fetched.text)) throw new CollectorError('invalid_subscription', '這個網址沒有 RSS feed。');
      }
      const feed = parseFeed(fetched.text, fetched.url);
      const id = subscriptionId(fetched.url);
      remember(id, feed);
      return { id, title: feed.title, url: fetched.url };
    },

    async *listSubscriptionItems(target, context) {
      const { feed } = await readFeed(target, context);
      for (const entry of feed.entries) {
        const item: ListedItem = {
          key: articleKey(target.id, entry), url: entry.link ?? target.url, title: entry.title || null,
          publishedAt: entry.publishedAt, eligible: true,
        };
        yield item;
      }
    },
  };

  const urlCollection: SubscribingPlugin<RssSettings>['urlCollection'] = {
    ...RSS_COLLECTION,
    subscription,

    async captureItem(ref, context) {
      const target = context.subscription;
      if (!target) throw new CollectorError('invalid_url', 'RSS 文章只能透過訂閱收集。');
      const cached = read.get(target.id);
      const current = cached && now() - cached.at < FEED_CACHE_MS && cached.entries.has(ref.key) ? cached : await readFeed(target, context);
      const entry = current.entries.get(ref.key);
      if (!entry) throw new CollectorError('article_missing', '這篇文章已不在 feed 中。');
      if (context.publishedNotBefore && entry.publishedAt && entry.publishedAt < context.publishedNotBefore) {
        throw new CollectorError('out_of_range', '這篇文章的發布時間早於收集範圍。');
      }
      return {
        key: ref.key,
        sourceUrl: entry.link ?? target.url,
        title: entry.title || '無標題',
        publisher: { id: target.id, name: current.feed.title },
        publishedAt: entry.publishedAt,
        bodyMarkdown: await htmlToMarkdown(entry.html, entry.base),
        contentExtent: entry.extent,
        details: null,
      };
    },
  };

  return { ...rssDefinition, urlCollection };
}

export function createRssPlugin(runtime: PluginRuntime): SubscribingPlugin<RssSettings> {
  const gate = runtime.gate(RSS_PACING.group);
  return rssPlugin((url, context) =>
    gate.run(context.priority ?? 'background', () => fetchFeed(url, context.signal), context.signal));
}
