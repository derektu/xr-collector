// Broken, the add box offers the wrong action for a pasted address.
import { describe, expect, it, vi } from 'vitest';
import { INTERVAL_OPTIONS } from '../../../../src/shared/sources/collection-settings.js';
import { DEFAULT_POLICY } from '../../../../src/domain/sources/youtube/settings.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { SubscriptionPreview } from '../../../../src/shared/subscriptions/subscription-types.js';
import { createHttpApp } from '../../../../src/transport/server/app.js';
import type { SubscriptionServiceView } from '../../../../src/transport/server/routes/subscriptions.js';
import { subscriptionCollection, subscriptionRegistry } from '../../../support/subscription-collection.js';
import { recognizeUrl, sourceTypeDeclarations } from '../../../../src/domain/sources/source-types.js';
import type { SourceRegistry } from '../../../../src/shared/sources/source-registry.js';
import { PRODUCT_SOURCES, productSourcesWith } from '../../../support/product-sources.js';
import { fakeDefinition } from '../../../support/fake-source-plugin.js';

const own = { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'published' as const };
const CHANNEL_ID = 'UCchannel-one-xxxxxxxxxx';

function channelsWith(previews: Record<string, { enabled: boolean } | null>, failure?: CollectorError) {
  const preview = vi.fn(async (url: string): Promise<SubscriptionPreview> => {
    if (failure) throw failure;
    if (!(url in previews)) throw new CollectorError('invalid_subscription', '無法辨認這個 YouTube 頻道。');
    return {
      type: 'youtube', target: { id: CHANNEL_ID, title: '頻道一', url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos` },
      subscription: previews[url] ? { ...previews[url]!, settings: own } : null,
      settings: previews[url] ? own : { ...DEFAULT_POLICY, documentStatus: 'published' },
      autoCollection: true,
    };
  });
  const channels = subscriptionCollection('youtube', { preview, listSubscriptions: async () => [], checkJobs: () => [] });
  return { channels, preview };
}

async function recognize(url: unknown, channels: SubscriptionServiceView, sources: SourceRegistry = PRODUCT_SOURCES, intent?: string) {
  const app = await createHttpApp({ sources, subscriptions: subscriptionRegistry([channels], sources) });
  const payload = { ...(url === undefined ? {} : { url }), ...(intent === undefined ? {} : { intent }) };
  const response = await app.inject({ method: 'POST', url: '/api/url-recognitions', payload });
  await app.close();
  return response;
}

describe('source type declarations (T-01)', () => {
  it('publishes YouTube with its kinds, login need and the setting options with their defaults', async () => {
    const app = await createHttpApp({ sources: PRODUCT_SOURCES, });
    const response = await app.inject({ method: 'GET', url: '/api/source-types' });
    await app.close();

    expect(response.statusCode).toBe(200);
    const { sourceTypes } = response.json();
    expect(sourceTypes.map((type: { id: string }) => type.id)).toEqual(['youtube', 'note', 'file', 'web', 'rss']);
    const [youtube] = sourceTypes;
    expect(youtube).toMatchObject({
      label: 'YouTube', icon: 'youtube', requiresLogin: false,
      kinds: [
        { id: 'video', label: 'YouTube 影片', capability: 'single' },
        { id: 'channel', label: 'YouTube 頻道', capability: 'subscription' },
      ],
    });
    expect(youtube.settings).toMatchObject([
      { input: 'choice', key: 'intervalMinutes', label: '檢查頻率', options: INTERVAL_OPTIONS.map((value) => ({ value })) },
      { input: 'number', key: 'backfillDays', label: '時間範圍', min: 1, max: 60, unit: '天' },
      { input: 'number', key: 'backfillMaxItems', label: '數量上限', min: 1, max: 100, unit: '支影片' },
      { input: 'choice', key: 'documentStatus', label: '預設狀態', options: [{ value: 'published' }, { value: 'draft' }] },
    ]);
    expect(Object.fromEntries(youtube.settings.map((field: { key: string; default: unknown }) => [field.key, field.default]))).toEqual({ ...DEFAULT_POLICY, documentStatus: 'published' });
    expect(youtube.settings[0].options.map((option: { label: string }) => option.label)).toEqual(['每 15 分鐘', '每 30 分鐘', '每 1 小時', '每 3 小時', '每 6 小時', '每 12 小時', '每天']);
    expect(youtube).not.toHaveProperty('recognize');
  });
});

describe('URL recognition (T-02 to T-05)', () => {
  it.each([
    'https://youtu.be/dQw4w9WgXcQ?t=12',
    'youtube.com/watch?v=dQw4w9WgXcQ',
    'youtu.be/dQw4w9WgXcQ',
  ])('recognizes %s as one video to collect without resolving anything', async (url) => {
    const { channels, preview } = channelsWith({});
    const response = await recognize(url, channels);

    expect(response.statusCode).toBe(200);
    const recognition = response.json().recognition;
    expect(recognition).toEqual({
      status: 'ready', capability: 'single', sourceType: 'youtube', kind: 'video', kindLabel: 'YouTube 影片',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      target: { id: 'dQw4w9WgXcQ', title: null, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      actions: [{
        id: 'collect', label: '收集影片', primary: true,
        request: { method: 'POST', path: '/api/items', body: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
      }],
      alternative: null,
    });
    for (const key of ['subscription', 'settings', 'autoCollection', 'login', 'message']) {
      expect(key in recognition).toBe(false);
    }
    expect(preview).not.toHaveBeenCalled();
  });

  it.each([
    ['@channel-one', 'https://www.youtube.com/@channel-one'],
    ['www.youtube.com/@channel-one', 'https://www.youtube.com/@channel-one'],
  ])('offers to subscribe to an unsubscribed channel %s with the type defaults', async (input, resolved) => {
    const { channels, preview } = channelsWith({ [resolved]: null });
    const recognition = (await recognize(input, channels)).json().recognition;

    expect(preview).toHaveBeenCalledWith(resolved, expect.any(AbortSignal));
    expect(recognition).toEqual({
      status: 'ready', capability: 'subscription', sourceType: 'youtube', kind: 'channel', kindLabel: 'YouTube 頻道',
      url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos`,
      target: { id: CHANNEL_ID, title: '頻道一', url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos` },
      subscription: null, settings: { ...DEFAULT_POLICY, documentStatus: 'published' }, autoCollection: true,
      actions: [{
        id: 'subscribe', label: '訂閱頻道', primary: true,
        request: { method: 'POST', path: '/api/subscriptions', body: { url: `https://www.youtube.com/channel/${CHANNEL_ID}/videos` } },
      }],
    });
    for (const key of ['login', 'message', 'alternative']) {
      expect(key in recognition).toBe(false);
    }
  });

  it('offers to resume a paused channel and offers nothing for an active one', async () => {
    const paused = (await recognize('@channel-one', channelsWith({ 'https://www.youtube.com/@channel-one': { enabled: false } }).channels)).json().recognition;
    const active = (await recognize('@channel-one', channelsWith({ 'https://www.youtube.com/@channel-one': { enabled: true } }).channels)).json().recognition;

    expect(paused).toMatchObject({
      status: 'ready', subscription: { id: CHANNEL_ID, enabled: false, settings: own },
      actions: [{ id: 'resume', label: '恢復訂閱', request: { method: 'PATCH', path: `/api/subscriptions/youtube/${CHANNEL_ID}`, body: { enabled: true } } }],
    });
    expect(active).toMatchObject({ status: 'ready', subscription: { id: CHANNEL_ID, enabled: true }, actions: [] });
  });

  it('reports a channel that names none as unsupported and one that cannot be read now as unavailable', async () => {
    const missing = (await recognize('@nobody', channelsWith({}).channels)).json().recognition;
    const offline = (await recognize('@channel-one', channelsWith({}, new CollectorError('network_error', '連線逾時，請稍後再試。')).channels)).json().recognition;

    expect(missing).toEqual({
      status: 'unsupported', url: 'https://www.youtube.com/@nobody', sourceType: 'youtube', message: '無法辨認這個 YouTube 頻道。',
    });
    for (const key of ['capability', 'kind', 'kindLabel', 'target', 'subscription', 'settings', 'autoCollection', 'actions', 'login', 'alternative']) {
      expect(key in missing).toBe(false);
    }
    expect(offline).toEqual({
      status: 'unavailable', url: 'https://www.youtube.com/@channel-one', sourceType: 'youtube',
      kind: 'channel', kindLabel: 'YouTube 頻道', message: '連線逾時，請稍後再試。',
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
  ])('answers %s as unsupported with a reason', async (url, sourceType, reason) => {
    const response = await recognize(url, channelsWith({}).channels);

    expect(response.statusCode).toBe(200);
    const recognition = response.json().recognition;
    expect(recognition).toMatchObject({ status: 'unsupported', sourceType, message: expect.stringContaining(reason) });
    for (const key of ['capability', 'kind', 'kindLabel', 'actions', 'target', 'settings', 'login', 'alternative']) {
      expect(key in recognition).toBe(false);
    }
  });

  it.each([undefined, '', '   ', 42])('rejects a missing or empty address (%s) as a malformed request', async (url) => {
    const response = await recognize(url, channelsWith({}).channels);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('answers login_required for a type that needs an account, without recognizing the address', async () => {
    const classifyFixture = vi.fn();
    const fake = fakeDefinition('fixture', 'fixture-net');
    const fixture = { ...fake, label: '登入測試', urlCollection: { ...fake.urlCollection, requiresLogin: true, classify: classifyFixture } };
    const { channels, preview } = channelsWith({});
    const recognition = (await recognize('https://fixture.example/page', channels, productSourcesWith(fixture))).json().recognition;

    expect(recognition).toEqual({
      status: 'login_required', sourceType: 'fixture', url: 'https://fixture.example/page',
      login: { sourceType: 'fixture', label: '登入測試', message: '需要先登入 登入測試 才能收集這個網址的內容。' },
    });
    for (const key of ['capability', 'kind', 'kindLabel', 'target', 'subscription', 'settings', 'autoCollection', 'actions', 'message', 'alternative']) {
      expect(key in recognition).toBe(false);
    }
    expect(classifyFixture).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  });

  it.each([
    ['https://example.com/article', 'https://example.com/article'],
    ['example.com/article', 'https://example.com/article'],
    ['www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ'],
  ])('hands %s, a web address no other type owns, to RSS to look for a feed when subscribing', async (input, resolved) => {
    const preview = vi.fn(async (): Promise<SubscriptionPreview> => {
      throw new CollectorError('invalid_subscription', '這個網址沒有 RSS feed。');
    });
    const feeds = subscriptionCollection('rss', { preview, listSubscriptions: async () => [], checkJobs: () => [] });
    const recognition = (await recognize(input, feeds, PRODUCT_SOURCES, 'subscribe')).json().recognition;

    expect(preview).toHaveBeenCalledWith(resolved, expect.any(AbortSignal));
    expect(recognition).toEqual({
      status: 'unsupported', url: resolved, sourceType: 'rss', message: '這個網址沒有 RSS feed。',
    });
    expect('kind' in recognition).toBe(false);
    expect('actions' in recognition).toBe(false);
  });

  it('offers to subscribe to the feed a web address leads to', async () => {
    const target = { id: '0123456789abcdef', title: '部落格', url: 'https://example.com/feed.xml' };
    const preview = vi.fn(async (): Promise<SubscriptionPreview> => ({
      type: 'rss', target, subscription: null, settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' }, autoCollection: true,
    }));
    const feeds = subscriptionCollection('rss', { preview, listSubscriptions: async () => [], checkJobs: () => [] });
    const recognition = (await recognize('https://example.com/', feeds, PRODUCT_SOURCES, 'subscribe')).json().recognition;

    expect(recognition).toMatchObject({
      status: 'ready', capability: 'subscription', sourceType: 'rss', kind: 'feed', kindLabel: 'RSS', target,
      actions: [{ id: 'subscribe', label: '訂閱網站', request: { method: 'POST', path: '/api/subscriptions', body: { url: target.url } } }],
    });
  });

  it('lets the first declaration that owns an address recognize it', async () => {
    const { channels } = channelsWith({});
    const recognition = await recognizeUrl(' https://youtu.be/dQw4w9WgXcQ ', sourceTypeDeclarations(PRODUCT_SOURCES), { previewSubscription: (_type, url) => channels.preview(url), previewItem: async () => null });
    expect(recognition).toMatchObject({ status: 'ready', kind: 'video' });
  });
});
