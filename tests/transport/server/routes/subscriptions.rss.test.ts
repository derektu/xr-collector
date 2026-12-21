// Broken, an Agent cannot manage RSS subscriptions or read their documents.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fetchFeed, rssPlugin, subscriptionId } from '../../../../src/domain/sources/rss/server.js';
import { fetchPage, webPlugin } from '../../../../src/domain/sources/web/server.js';
import type { SourcePlugin } from '../../../../src/shared/sources/source-contract.js';
import { activityOf, createTestHttpApp } from '../../../support/api-routes.js';
import { recordingLog } from '../../../support/log.js';
import { memoryJobRecords } from '../../../../src/app/runtime/job-records.js';
import { itemPreviewer } from '../../../../src/domain/sources/item-preview.js';
import { page, rss2, SyntheticFeeds } from '../../../support/synthetic-feeds.js';
import { youtubePlugins } from '../../../support/youtube-sources.js';
import { cleanUp, machine, open, seed, temp } from '../../../support/exchange-fixtures.js';
import { eventually } from '../../../support/wait.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';

const TOKEN = 'rss-routes-token';
let feeds: SyntheticFeeds;
beforeEach(async () => { feeds = await SyntheticFeeds.start(); });
afterEach(async () => {
  await cleanUp();
  await feeds.close();
});

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

async function world() {
  const at = await machine('A', await temp());
  await seed(at.vault);
  const plugins: SourcePlugin[] = [
    ...youtubePlugins(), webPlugin((url, context) => fetchPage(url, context.signal)), rssPlugin((url, context) => fetchFeed(url, context.signal)),
  ];
  const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() });
  const workspace = await open(at, { plugins, jobStore: records.jobs });
  const vault = {
    documents: workspace.documents, jobs: workspace.jobs, previewItem: itemPreviewer(plugins), subscriptions: workspace.subscriptions, schedule: workspace.schedule,
    activity: activityOf(records, at.vault),
  };
  const agent = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault, listener: { agentAuthorize: acceptsBearer(TOKEN) } });
  const send = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const response = await agent.inject({
      method, url, headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: response.statusCode, body: response.json() };
  };
  const settled = async (id: string) => {
    await eventually(async () => expect((await send('GET', `/api/jobs/${id}`)).body.job.state).toMatch(/^(completed|failed)$/u));
    return (await send('GET', `/api/jobs/${id}`)).body.job;
  };
  return { workspace, agent, send, settled, close: () => agent.close() };
}

describe('RSS on the shared routes (R11-T9)', () => {
  it('recognizes, previews, subscribes, reads, changes, checks and removes an RSS subscription', async () => {
    feeds.set('/feed.xml', { body: rss2('【合成】部落格', [{ title: '【合成】一', guid: '1', link: '/1', publishedAt: ago(1), summary: '摘要' }]) });
    feeds.set('/', { body: page('首頁', [{ href: '/feed.xml' }]), contentType: 'text/html' });
    const w = await world();
    const id = subscriptionId(feeds.url('/feed.xml'));

    const recognition = (await w.send('POST', '/api/url-recognitions', { url: feeds.url('/'), intent: 'subscribe' })).body.recognition;
    expect(recognition).toMatchObject({
      status: 'ready', sourceType: 'rss', kind: 'feed', kindLabel: 'RSS', target: { id, title: '【合成】部落格', url: feeds.url('/feed.xml') },
      actions: [{ id: 'subscribe', label: '訂閱網站', request: { method: 'POST', path: '/api/subscriptions', body: { url: feeds.url('/feed.xml') } } }],
    });
    expect((await w.send('POST', '/api/subscription-previews', { url: feeds.url('/') })).body.preview)
      .toMatchObject({ type: 'rss', subscription: null, settings: { intervalMinutes: 60, backfillDays: 7, backfillMaxItems: 30, documentStatus: 'published' } });

    const added = await w.settled((await w.send('POST', '/api/subscriptions', { url: feeds.url('/'), settings: { backfillMaxItems: 5 } })).body.job.id);
    expect(added).toMatchObject({ kind: 'rss.feed-add', result: { outcome: 'created' } });
    expect(await w.settled(added.result.followUpJobId)).toMatchObject({ kind: 'rss.feed', state: 'completed' });

    const patched = await w.send('PATCH', `/api/subscriptions/rss/${id}`, { settings: { backfillDays: 45 } });
    expect(patched).toMatchObject({ status: 200 });
    expect((await w.send('PATCH', `/api/subscriptions/rss/${id}`, { settings: { backfillDays: 61 } })).status).toBe(400);
    const detail = (await w.send('GET', `/api/subscriptions/rss/${id}`)).body;
    expect(detail).toMatchObject({
      subscription: { id, type: 'rss', kind: 'feed', kindLabel: 'RSS', settings: { backfillDays: 45, backfillMaxItems: 5 } },
      collection: [{ kind: 'check', created: 1 }, { kind: 'collected', title: '【合成】一' }],
    });
    const documents = (await w.send('GET', '/api/documents?sourceType=rss')).body.documents;
    expect(documents).toMatchObject([{ sourceType: 'rss', type: 'Article', title: '【合成】一', publisher: { id, name: '【合成】部落格' } }]);
    expect((await w.send('GET', `/api/documents/${encodeURIComponent(documents[0].id)}`)).body.document)
      .toMatchObject({ contentExtent: 'summary', bodyMarkdown: '摘要' });

    feeds.set('/feed.xml', { body: rss2('【合成】部落格', [{ title: '【合成】二', guid: '2', link: '/2', publishedAt: ago(0.5), content: '<p>全文</p>' }, { title: '【合成】一', guid: '1', link: '/1', publishedAt: ago(1), summary: '摘要' }]) });
    const checks = (await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type: 'rss', id }] })).body;
    await w.settled(checks.submissions[0].job.id);
    expect((await w.send('GET', '/api/documents?sourceType=rss')).body.documents).toHaveLength(2);

    expect((await w.send('DELETE', `/api/subscriptions/rss/${id}?documents=delete`)).status).toBe(200);
    await eventually(async () => expect((await w.send('GET', '/api/documents?sourceType=rss')).body.documents).toEqual([]));
    expect((await w.send('GET', `/api/subscriptions/rss/${id}`)).body.error.code).toBe('subscription_not_found');
    await w.close();
  });
});
