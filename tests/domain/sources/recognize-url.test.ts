// Broken, pasting a URL offers the wrong action or source type, ignores intent or login requirements,
// loses RSS feed alternatives on web pages, or itemPreviewer drops plugin preview wiring.
import { describe, expect, it, vi } from 'vitest';
import { itemPreviewer } from '../../../src/domain/sources/item-preview.js';
import { recognizeUrl, sourceTypeDeclarations, type RecognitionContext } from '../../../src/domain/sources/source-types.js';
import { DEFAULT_POLICY } from '../../../src/domain/sources/youtube/settings.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { ItemPreview, ItemRef, UrlCollectingPlugin } from '../../../src/shared/sources/source-contract.js';
import type { SubscriptionPreview } from '../../../src/shared/subscriptions/subscription-types.js';
import { fakeDefinition } from '../../support/fake-source-plugin.js';
import { PRODUCT_SOURCES, productSourcesWith } from '../../support/product-sources.js';

const CHANNEL_ID = 'UCchannel-one-xxxxxxxxxx';
const OWN_SETTINGS = { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'published' as const };
const PRODUCT_RECOGNIZERS = sourceTypeDeclarations(PRODUCT_SOURCES);

function youtubeContext(
  previews: Record<string, { enabled: boolean } | null> = {},
  options: { failure?: CollectorError; previewItem?: RecognitionContext['previewItem'] } = {},
) {
  const previewSubscription = vi.fn(async (_type: string, url: string): Promise<SubscriptionPreview> => {
    if (options.failure) throw options.failure;
    if (!(url in previews)) throw new CollectorError('invalid_subscription', '無法辨認這個 YouTube 頻道。');
    const existing = previews[url];
    return {
      type: 'youtube',
      target: { id: CHANNEL_ID, title: '頻道一', url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos` },
      subscription: existing ? { ...existing, settings: OWN_SETTINGS } : null,
      settings: existing ? OWN_SETTINGS : { ...DEFAULT_POLICY, documentStatus: 'published' },
      autoCollection: true,
    };
  });
  const previewItem = vi.fn(options.previewItem ?? (async () => null));
  return { context: { previewSubscription, previewItem }, previewSubscription, previewItem };
}

describe('recognizeUrl', () => {
  it.each([
    'https://youtu.be/dQw4w9WgXcQ?t=12',
    'youtube.com/watch?v=dQw4w9WgXcQ',
    'youtu.be/dQw4w9WgXcQ',
    ' https://youtu.be/dQw4w9WgXcQ ',
  ])('recognizes %s as a single YouTube video without previewing subscriptions', async (input) => {
    const { context, previewSubscription } = youtubeContext();
    const recognition = await recognizeUrl(input, PRODUCT_RECOGNIZERS, context);

    expect(recognition).toEqual({
      status: 'ready',
      capability: 'single',
      sourceType: 'youtube',
      kind: 'video',
      kindLabel: 'YouTube 影片',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      target: { id: 'dQw4w9WgXcQ', title: null, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      actions: [{
        id: 'collect',
        label: '收集影片',
        primary: true,
        request: { method: 'POST', path: '/api/items', body: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
      }],
      alternative: null,
    });
    for (const key of ['subscription', 'settings', 'autoCollection', 'login', 'message']) {
      expect(key in recognition).toBe(false);
    }
    expect(previewSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['@channel-one', 'https://www.youtube.com/@channel-one'],
    ['www.youtube.com/@channel-one', 'https://www.youtube.com/@channel-one'],
  ])('offers to subscribe to an unsubscribed YouTube channel %s with type defaults', async (input, resolved) => {
    const { context, previewSubscription } = youtubeContext({ [resolved]: null });
    const recognition = await recognizeUrl(input, PRODUCT_RECOGNIZERS, context);

    expect(previewSubscription).toHaveBeenCalledWith('youtube', resolved);
    expect(recognition).toEqual({
      status: 'ready',
      capability: 'subscription',
      sourceType: 'youtube',
      kind: 'channel',
      kindLabel: 'YouTube 頻道',
      url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos`,
      target: { id: CHANNEL_ID, title: '頻道一', url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos` },
      subscription: null,
      settings: { ...DEFAULT_POLICY, documentStatus: 'published' },
      autoCollection: true,
      actions: [{
        id: 'subscribe',
        label: '訂閱頻道',
        primary: true,
        request: { method: 'POST', path: '/api/subscriptions', body: { url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos` } },
      }],
    });
    for (const key of ['login', 'message', 'alternative']) {
      expect(key in recognition).toBe(false);
    }
  });

  it('offers resume for a paused channel and no actions for an active channel', async () => {
    const paused = await recognizeUrl(
      '@channel-one',
      PRODUCT_RECOGNIZERS,
      youtubeContext({ 'https://www.youtube.com/@channel-one': { enabled: false } }).context,
    );
    const active = await recognizeUrl(
      '@channel-one',
      PRODUCT_RECOGNIZERS,
      youtubeContext({ 'https://www.youtube.com/@channel-one': { enabled: true } }).context,
    );

    expect(paused).toMatchObject({
      status: 'ready',
      subscription: { id: CHANNEL_ID, enabled: false, settings: OWN_SETTINGS },
      actions: [{
        id: 'resume',
        label: '恢復訂閱',
        request: { method: 'PATCH', path: `/api/subscriptions/youtube/${CHANNEL_ID}`, body: { enabled: true } },
      }],
    });
    expect(active).toMatchObject({
      status: 'ready',
      subscription: { id: CHANNEL_ID, enabled: true },
      actions: [],
    });
  });

  it('reports invalid_subscription as unsupported and transient errors as unavailable', async () => {
    const missing = await recognizeUrl('@nobody', PRODUCT_RECOGNIZERS, youtubeContext().context);
    const offline = await recognizeUrl(
      '@channel-one',
      PRODUCT_RECOGNIZERS,
      youtubeContext({}, { failure: new CollectorError('network_error', '連線逾時，請稍後再試。') }).context,
    );

    expect(missing).toEqual({
      status: 'unsupported',
      url: 'https://www.youtube.com/@nobody',
      sourceType: 'youtube',
      message: '無法辨認這個 YouTube 頻道。',
    });
    for (const key of ['capability', 'kind', 'kindLabel', 'target', 'subscription', 'settings', 'autoCollection', 'actions', 'login', 'alternative']) {
      expect(key in missing).toBe(false);
    }

    expect(offline).toEqual({
      status: 'unavailable',
      url: 'https://www.youtube.com/@channel-one',
      sourceType: 'youtube',
      kind: 'channel',
      kindLabel: 'YouTube 頻道',
      message: '連線逾時，請稍後再試。',
    });
    for (const key of ['capability', 'target', 'subscription', 'settings', 'autoCollection', 'actions', 'login', 'alternative']) {
      expect(key in offline).toBe(false);
    }
  });

  it.each([
    ['https://www.youtube.com/playlist?list=PLabc', 'youtube', '播放清單'],
    ['https://www.youtube.com/feed/trending', 'youtube', '不包含可辨識'],
    ['not a url', null, '請貼上完整網址'],
    ['ftp://example.com/feed', null, '目前還不支援這個網站'],
    ['youtube', null, '請貼上完整網址'],
  ])('answers %s as unsupported with a reason', async (input, sourceType, reason) => {
    const recognition = await recognizeUrl(input, PRODUCT_RECOGNIZERS, youtubeContext().context);

    expect(recognition).toMatchObject({
      status: 'unsupported',
      sourceType,
      message: expect.stringContaining(reason),
    });
    for (const key of ['capability', 'kind', 'kindLabel', 'actions', 'target', 'settings', 'login', 'alternative']) {
      expect(key in recognition).toBe(false);
    }
  });

  it('answers login_required for a source requiring login without classifying or previewing', async () => {
    const classify = vi.fn();
    const fake = fakeDefinition('fixture', 'fixture-net');
    const fixture = { ...fake, label: '登入測試', urlCollection: { ...fake.urlCollection, requiresLogin: true, classify } };
    const { context, previewSubscription, previewItem } = youtubeContext();

    const recognition = await recognizeUrl(
      'https://fixture.example/page',
      sourceTypeDeclarations(productSourcesWith(fixture)),
      context,
    );

    expect(recognition).toEqual({
      status: 'login_required',
      sourceType: 'fixture',
      url: 'https://fixture.example/page',
      login: { sourceType: 'fixture', label: '登入測試', message: '需要先登入 登入測試 才能收集這個網址的內容。' },
    });
    for (const key of ['capability', 'kind', 'kindLabel', 'target', 'subscription', 'settings', 'autoCollection', 'actions', 'message', 'alternative']) {
      expect(key in recognition).toBe(false);
    }
    expect(classify).not.toHaveBeenCalled();
    expect(previewSubscription).not.toHaveBeenCalled();
    expect(previewItem).not.toHaveBeenCalled();
  });

  it.each([
    ['https://example.com/article', 'https://example.com/article'],
    ['example.com/article', 'https://example.com/article'],
    ['www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ'],
  ])('hands %s to RSS when subscribing and reports unsupported when no feed exists', async (input, resolved) => {
    const previewSubscription = vi.fn(async (): Promise<SubscriptionPreview> => {
      throw new CollectorError('invalid_subscription', '這個網址沒有 RSS feed。');
    });
    const recognition = await recognizeUrl(
      input,
      PRODUCT_RECOGNIZERS,
      { previewSubscription, previewItem: async () => null },
      'subscribe',
    );

    expect(previewSubscription).toHaveBeenCalledWith('rss', resolved);
    expect(recognition).toEqual({
      status: 'unsupported',
      url: resolved,
      sourceType: 'rss',
      message: '這個網址沒有 RSS feed。',
    });
    expect('kind' in recognition).toBe(false);
    expect('actions' in recognition).toBe(false);
  });

  it('recognizes a web page with an RSS alternative, delegates feed URLs to RSS, and handles item preview failures', async () => {
    const feedTarget = { id: '0123456789abcdef', title: '部落格', url: 'https://example.com/feed.xml' };
    const canonicalRef: ItemRef = { key: '1122334455667788', url: 'https://example.com/news/1', title: '颱風過境' };
    const previewSubscription = vi.fn(async (): Promise<SubscriptionPreview> => ({
      type: 'rss',
      target: feedTarget,
      subscription: null,
      settings: { intervalMinutes: 60, backfillDays: 7, backfillMaxItems: 30, documentStatus: 'published' },
      autoCollection: true,
    }));
    const previewItem = vi.fn(async (_type: string, ref: ItemRef): Promise<ItemPreview | null> => {
      if (ref.url.endsWith('/feed.xml')) return { kind: 'subscription' };
      if (ref.url.endsWith('/broken')) throw new CollectorError('page_not_found', '找不到這個網頁。');
      if (ref.url.endsWith('/plain')) return { kind: 'item', ref: { ...ref, title: '純文章' }, subscribable: false };
      return { kind: 'item', ref: canonicalRef, subscribable: true };
    });
    const context: RecognitionContext = { previewSubscription, previewItem };

    const pageWithFeed = await recognizeUrl('https://example.com/news/1?utm_source=x#top', PRODUCT_RECOGNIZERS, context, 'collect');
    expect(pageWithFeed).toEqual({
      status: 'ready',
      capability: 'single',
      sourceType: 'web',
      kind: 'page',
      kindLabel: '網頁',
      url: canonicalRef.url,
      target: { id: canonicalRef.key, title: '颱風過境', url: canonicalRef.url },
      actions: [{
        id: 'collect',
        label: '收集網頁',
        primary: true,
        request: { method: 'POST', path: '/api/items', body: { url: canonicalRef.url } },
      }],
      alternative: { intent: 'subscribe', sourceType: 'rss', kind: 'feed', kindLabel: 'RSS' },
    });
    expect('settings' in pageWithFeed).toBe(false);

    const plainPage = await recognizeUrl('https://example.com/plain', PRODUCT_RECOGNIZERS, context, 'collect');
    expect(plainPage).toMatchObject({ status: 'ready', sourceType: 'web', kind: 'page', alternative: null });

    const feedWithCollectIntent = await recognizeUrl('https://example.com/feed.xml', PRODUCT_RECOGNIZERS, context, 'collect');
    expect(feedWithCollectIntent).toMatchObject({
      status: 'ready',
      capability: 'subscription',
      sourceType: 'rss',
      kind: 'feed',
      kindLabel: 'RSS',
      target: feedTarget,
      actions: [{ id: 'subscribe', label: '訂閱網站', request: { method: 'POST', path: '/api/subscriptions', body: { url: feedTarget.url } } }],
    });
    expect('alternative' in feedWithCollectIntent).toBe(false);

    const subscribedFromPage = await recognizeUrl('https://example.com/news/1', PRODUCT_RECOGNIZERS, context, 'subscribe');
    expect(subscribedFromPage).toMatchObject({
      status: 'ready',
      capability: 'subscription',
      sourceType: 'rss',
      kind: 'feed',
      target: feedTarget,
    });

    const unavailable = await recognizeUrl('https://example.com/broken', PRODUCT_RECOGNIZERS, context, 'collect');
    expect(unavailable).toEqual({
      status: 'unavailable',
      url: 'https://example.com/broken',
      sourceType: 'web',
      kind: 'page',
      kindLabel: '網頁',
      message: '找不到這個網頁。',
    });
  });
});

describe('itemPreviewer', () => {
  const ref: ItemRef = { key: 'item-1', url: 'https://example.test/post', title: null };

  function makePlugin(id: string, previewItem?: UrlCollectingPlugin['urlCollection']['previewItem']): UrlCollectingPlugin {
    return {
      id,
      label: id,
      icon: id,
      item: { noun: '項目', measureWord: '篇', keyPattern: /^[\w-]+$/u, documentType: 'Article' },
      frontmatter: { write: () => ({}), read: () => null },
      urlCollection: {
        kinds: [],
        requiresLogin: false,
        prompts: {
          anyInputHint: '', itemInputHint: '', subscriptionInputHint: '',
          itemPlaceholder: '', subscriptionPlaceholder: '', itemCardText: '',
        },
        jobKindNames: { item: `${id}.item` },
        owns: () => true,
        classify: () => ({ kind: 'item', ref }),
        parseItem: () => ref,
        classifyFailure: () => 'skip',
        pacing: null,
        captureItem: async () => { throw new Error('unused'); },
        ...(previewItem ? { previewItem } : {}),
      },
    };
  }

  it('forwards interactive context and signal to plugins with previewItem, returns null without it, and rejects unknown types', async () => {
    const previewFn = vi.fn(async (): Promise<ItemPreview> => ({ kind: 'item', ref, subscribable: true }));
    const preview = itemPreviewer([makePlugin('web', previewFn), makePlugin('youtube')]);
    const controller = new AbortController();

    expect(await preview('web', ref, controller.signal)).toEqual({ kind: 'item', ref, subscribable: true });
    expect(previewFn).toHaveBeenCalledWith(ref, { priority: 'interactive', signal: controller.signal });

    expect(await preview('youtube', ref)).toBeNull();
    await expect(preview('unknown', ref)).rejects.toThrow('does not collect by address or is not assembled');
  });
});
