// Broken, RSS subscriptions do not check, remove or exchange as they do in the product.
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { createdSubscription } from '../../../support/job-manager.js';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { openJobRecords } from '../../../../src/app/runtime/job-records.js';
import { memoryJobRecords } from '../../../support/job-records.js';
import { PacingGate, type PacingEvent } from '../../../../src/domain/pacing/pacing-gate.js';
import { createRssPlugin, FEED_CACHE_MS, fetchFeed, rssDefinition, rssPlugin, subscriptionId } from '../../../../src/domain/sources/rss/server.js';
import { collectionRecord } from '../../../../src/domain/sources/source-catalog.js';
import type { PluginRuntime } from '../../../../src/shared/sources/source-contract.js';
import type { SourcePlugin } from '../../../../src/shared/sources/source-contract.js';
import { importNewVault } from '../../../../src/domain/vault/exchange/vault-import.js';
import { openPackage } from '../../../../src/domain/vault/exchange/vault-package.js';
import { VaultSelection } from '../../../../src/domain/vault/vault-selection.js';
import type { VaultWorkspace } from '../../../../src/app/runtime/vault-workspace.js';
import { atom, page, rss2, type SyntheticArticle, SyntheticFeeds } from '../../../support/synthetic-feeds.js';
import { youtubePlugins } from '../../../support/youtube-sources.js';
import { cleanUp, exportFile, importFile, machine, open, seed, temp, type Machine } from '../../../support/exchange-fixtures.js';
import { waitForJobSettled } from '../../../support/job-harness.js';
import { eventually } from '../../../support/wait.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { recordingLog } from '../../../support/log.js';

let feeds: SyntheticFeeds;
beforeEach(async () => { feeds = await SyntheticFeeds.start(); });
afterEach(async () => {
  await cleanUp();
  await feeds.close();
});

// External: RSS 2.0 dates follow RFC 822, which carries whole seconds.
const now = Math.floor(Date.now() / 1000) * 1000;
const ago = (days: number) => new Date(now - days * 86_400_000);
const plugins = (): SourcePlugin[] => [...youtubePlugins(), rssPlugin((url, context) => fetchFeed(url, context.signal))];

const BLOG: SyntheticArticle[] = [
  { title: '【合成】全文文章', guid: 'post-3', link: '/posts/3', publishedAt: ago(1), content: '<h2>小標</h2><p>正文 <a href="/about">關於</a></p><table><tr><th>欄</th></tr><tr><td>值</td></tr></table>' },
  { title: '【合成】只有摘要', guid: 'post-2', link: '/posts/2', publishedAt: ago(3), summary: '<p>這是摘要。</p>' },
  { title: '【合成】缺 guid', link: '/posts/1', publishedAt: ago(5), summary: '<p>沒有 guid。</p>' },
  { title: '【合成】範圍外舊文', guid: 'post-0', link: '/posts/0', publishedAt: ago(90), summary: '<p>太舊。</p>' },
];

async function workspaceOf(at: Machine): Promise<VaultWorkspace> {
  await seed(at.vault);
  return open(at, { plugins: plugins() });
}

type Frontmatter = Record<string, unknown> & { collector: { id: string; content_extent: string } };

async function rssDocuments(vault: string): Promise<Array<{ front: Frontmatter; body: string }>> {
  const folder = path.join(vault, 'documents', 'rss');
  if (!existsSync(folder)) return [];
  return Promise.all((await readdir(folder)).sort().map(async (file) => {
    const [front, body] = (await readFile(path.join(folder, file), 'utf8')).replace(/^---\n/u, '').split('\n---\n');
    return { front: parse(front!) as Frontmatter, body: body!.trim() };
  }));
}

async function subscribe(workspace: VaultWorkspace, url: string) {
  const service = workspace.subscriptions.of('rss')!;
  const added = await waitForJobSettled(workspace.jobs, (await service.add(url)).job.id);
  expect(added).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
  return waitForJobSettled(workspace.jobs, createdSubscription(added).followUpJobId);
}

describe('subscribing to a feed through the core (R11-T5)', () => {
  it('subscribes through a site page and collects the newest articles within the range at the first check', async () => {
    feeds.set('/blog/feed.xml', { body: rss2('【合成】部落格', BLOG) });
    feeds.set('/blog/', { body: page('部落格', [{ href: 'feed.xml' }]), contentType: 'text/html; charset=utf-8' });
    const a = await machine('A', await temp());
    const workspace = await workspaceOf(a);
    const id = subscriptionId(feeds.url('/blog/feed.xml'));

    const preview = await workspace.subscriptions.of('rss')!.preview(feeds.url('/blog/'));
    expect(preview).toMatchObject({ type: 'rss', target: { id, title: '【合成】部落格', url: feeds.url('/blog/feed.xml') }, subscription: null });
    const check = await subscribe(workspace, feeds.url('/blog/'));
    expect(check).toMatchObject({ kind: 'rss.feed', state: 'completed', progress: { created: 3 } });

    const documents = await rssDocuments(a.vault);
    const byTitle = new Map(documents.map((document) => [document.front.title, document]));
    expect([...byTitle.keys()].sort()).toEqual(['【合成】全文文章', '【合成】只有摘要', '【合成】缺 guid']);
    expect(byTitle.get('【合成】全文文章')).toEqual({
      front: {
        type: 'Article', title: '【合成】全文文章', resource: feeds.url('/posts/3'), tags: [], status: 'published',
        collector: {
          id: expect.stringMatching(/^rss:[0-9a-f]{16}$/u), source: 'rss', source_id: expect.stringMatching(/^[0-9a-f]{16}$/u),
          publisher: '【合成】部落格', publisher_id: id, published_at: ago(1).toISOString(), collected_at: expect.any(String),
          content_extent: 'full', source_tags: [],
        },
      },
      body: `## 小標\n\n正文 [關於](${feeds.url('/about')})\n\n| 欄 |\n| - |\n| 值 |`,
    });
    expect(byTitle.get('【合成】只有摘要')!.front.collector.content_extent).toBe('summary');
    expect(byTitle.get('【合成】缺 guid')!.front.resource).toBe(feeds.url('/posts/1'));

    const read = await workspace.documents.read(byTitle.get('【合成】只有摘要')!.front.collector.id);
    expect(read).toMatchObject({ sourceType: 'rss', type: 'Article', contentExtent: 'summary', publisher: { id, name: '【合成】部落格' } });
    const detail = await workspace.subscriptions.of('rss')!.listSubscriptions();
    expect(detail).toMatchObject([{ id, title: '【合成】部落格', url: feeds.url('/blog/feed.xml') }]);
  });

  it('collects new articles at scheduled and immediate checks, and removes the subscription with its documents', async () => {
    feeds.set('/feed.atom', { body: atom('【合成】Atom 站', BLOG.slice(0, 2), feeds.url('/')) });
    const a = await machine('A', await temp());
    const workspace = await workspaceOf(a);
    const id = subscriptionId(feeds.url('/feed.atom'));
    await subscribe(workspace, feeds.url('/feed.atom'));
    expect((await rssDocuments(a.vault)).length).toBe(2);
    const service = workspace.subscriptions.of('rss')!;

    feeds.set('/feed.atom', { body: atom('【合成】Atom 站', [{ title: '【合成】定時新文', guid: 'n1', link: '/n/1', publishedAt: ago(0.5), content: '<p>新</p>' }, ...BLOG.slice(0, 2)], feeds.url('/')) });
    const [scheduled] = await service.startRun({ trigger: 'scheduled', subscriptionIds: [id] });
    expect(await waitForJobSettled(workspace.jobs, scheduled!.job.id)).toMatchObject({ scope: { trigger: 'scheduled' }, progress: { created: 1 } });

    feeds.set('/feed.atom', { body: atom('【合成】Atom 站', [{ title: '【合成】立即新文', guid: 'n2', link: '/n/2', publishedAt: ago(0.1), summary: '<p>摘</p>' }, { title: '【合成】定時新文', guid: 'n1', link: '/n/1', publishedAt: ago(0.5), content: '<p>新</p>' }, ...BLOG.slice(0, 2)], feeds.url('/')) });
    const [manual] = await service.startRun({ trigger: 'manual', subscriptionIds: [id] });
    expect(await waitForJobSettled(workspace.jobs, manual!.job.id)).toMatchObject({ scope: { trigger: 'manual' }, progress: { created: 1 } });
    expect((await rssDocuments(a.vault)).map((document) => document.front.title).sort())
      .toEqual(['【合成】全文文章', '【合成】只有摘要', '【合成】定時新文', '【合成】立即新文']);

    await service.remove(id, { documents: 'delete' });
    await eventually(async () => expect(await (await everyDocument(workspace.documents)).filter((document) => document.sourceType === 'rss').length).toBe(0));
    expect(await service.listSubscriptions()).toEqual([]);
    expect((await everyDocument(workspace.documents)).map((document) => document.id)).toEqual(['youtube:dQw4w9WgXcQ']);
  });

  it('records a check of an unreachable feed as failed and recovers at the next check', async () => {
    feeds.set('/feed.xml', { body: rss2('【合成】站', BLOG.slice(0, 1)) });
    const a = await machine('A', await temp());
    const workspace = await workspaceOf(a);
    const id = subscriptionId(feeds.url('/feed.xml'));
    await subscribe(workspace, feeds.url('/feed.xml'));
    const service = workspace.subscriptions.of('rss')!;

    feeds.set('/feed.xml', { status: 410, body: 'gone' });
    const [failed] = await service.startRun({ trigger: 'manual', subscriptionIds: [id] });
    expect(await waitForJobSettled(workspace.jobs, failed!.job.id)).toMatchObject({ state: 'failed', error: { code: 'feed_not_found' } });

    feeds.set('/feed.xml', { body: rss2('【合成】站', [{ title: '【合成】恢復後', guid: 'back', publishedAt: ago(0.2), summary: '回來了' }, ...BLOG.slice(0, 1)]) });
    const [next] = await service.startRun({ trigger: 'manual', subscriptionIds: [id] });
    expect(await waitForJobSettled(workspace.jobs, next!.job.id)).toMatchObject({ state: 'completed', progress: { created: 1 } });
  });
});

describe('a site that limits requests', () => {
  it('fails that feed\'s check and counts it, while another feed checked at the same time completes and RSS never cools down', async () => {
    feeds.set('/a.xml', { body: rss2('【合成】A 站', BLOG.slice(0, 1)) });
    feeds.set('/b.xml', { body: rss2('【合成】B 站', BLOG.slice(1, 2)) });
    const gate = await PacingGate.open(rssDefinition.urlCollection.pacing!, { log: recordingLog(), waitRangeMs: { min: 0, max: 0 }, statePath: null });
    const events: PacingEvent[] = [];
    gate.subscribe((event) => events.push(event));
    const rss = createRssPlugin({ gate: () => gate } as unknown as PluginRuntime);
    const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() });
    const jobStore = records.jobs;
    const a = await machine('A', await temp());
    await seed(a.vault);
    const workspace = await open(a, { plugins: [...youtubePlugins(), rss], pacing: [gate], jobStore });
    const idA = subscriptionId(feeds.url('/a.xml'));
    const idB = subscriptionId(feeds.url('/b.xml'));
    await subscribe(workspace, feeds.url('/a.xml'));
    await subscribe(workspace, feeds.url('/b.xml'));
    const service = workspace.subscriptions.of('rss')!;
    const stored = async (id: string) => (JSON.parse(await readFile(path.join(a.vault, 'settings', 'rss-subscriptions.json'), 'utf8'))
      .subscriptions as Array<Record<string, unknown>>).find((entry) => entry.id === id)!;

    feeds.set('/a.xml', { status: 429, body: 'slow down' });
    feeds.set('/b.xml', { body: rss2('【合成】B 站', [{ title: '【合成】B 新文章', guid: 'b-new', publishedAt: ago(0.2), summary: '新' }, ...BLOG.slice(1, 2)]) });
    const [checkA, checkB] = await service.startRun({ trigger: 'manual', subscriptionIds: [idA, idB] });
    const [endedA, endedB] = await Promise.all([waitForJobSettled(workspace.jobs, checkA!.job.id), waitForJobSettled(workspace.jobs, checkB!.job.id)]);
    expect(endedA).toMatchObject({ state: 'failed', error: { code: 'rate_limited' } });
    expect(endedA.retry).toBeNull();
    expect(endedB).toMatchObject({ state: 'completed', progress: { created: 1 } });
    expect(await stored(idA)).toMatchObject({ checkFailures: { count: 1, since: endedA.finishedAt, error: { code: 'rate_limited' } } });
    expect((await stored(idB)).checkFailures).toBeNull();
    expect(events).toEqual([]);
    expect(gate.status()).toMatchObject({ state: 'idle', level: 0 });
    expect(gate.status()).not.toHaveProperty('cooldownUntil');
    await jobStore.flush();
    const types = (await records.views.query({ limit: 200 }, workspace.activityScope())).events.map((event) => event.eventType);
    expect(types).not.toContain('rss.rate_limited');
    expect(types).not.toContain('job.deferred');

    feeds.set('/a.xml', { body: rss2('【合成】A 站', BLOG.slice(0, 1)) });
    const [next] = await service.startRun({ trigger: 'manual', subscriptionIds: [idA] });
    expect(await waitForJobSettled(workspace.jobs, next!.job.id)).toMatchObject({ state: 'completed' });
    expect((await stored(idA)).checkFailures).toBeNull();
  });
  it('counts an article whose capture meets a limit once per check and skips it after three checks, without failing the checks', async () => {
    const body = rss2('【合成】A 站', BLOG.slice(0, 1));
    feeds.set('/a.xml', { body });
    let clock = Date.now();
    let ageRead = false;
    let limited = false;
    let reads = 0;
    const now = () => {
      const value = clock;
      if (ageRead) {
        ageRead = false;
        clock += FEED_CACHE_MS + 1;
      }
      return value;
    };
    const source = rssPlugin(async (url, context) => {
      if (!limited || !url.endsWith('/a.xml')) return fetchFeed(url, context.signal);
      reads += 1;
      if (reads % 2 === 1) {
        ageRead = true;
        return fetchFeed(url, context.signal);
      }
      feeds.set('/a.xml', { status: 429, body: 'slow down' });
      try {
        return await fetchFeed(url, context.signal);
      } finally {
        feeds.set('/a.xml', { body: limitedBody });
      }
    }, { now });
    const a = await machine('A', await temp());
    await seed(a.vault);
    const workspace = await open(a, { plugins: [...youtubePlugins(), source] });
    const id = subscriptionId(feeds.url('/a.xml'));
    await subscribe(workspace, feeds.url('/a.xml'));
    const service = workspace.subscriptions.of('rss')!;
    const stored = async () => (JSON.parse(await readFile(path.join(a.vault, 'settings', 'rss-subscriptions.json'), 'utf8'))
      .subscriptions as Array<Record<string, unknown>>).find((entry) => entry.id === id)!;

    const limitedBody = rss2('【合成】A 站', [{ title: '【合成】被限制的文章', guid: 'limited', publishedAt: ago(0.2), summary: '限' }, ...BLOG.slice(0, 1)]);
    feeds.set('/a.xml', { body: limitedBody });
    limited = true;
    for (const attempts of [1, 2, 3]) {
      const [check] = await service.startRun({ trigger: 'manual', subscriptionIds: [id] });
      const ended = await waitForJobSettled(workspace.jobs, check!.job.id);
      expect(ended).toMatchObject({ state: 'completed', result: { outcome: 'partial' }, progress: { total: 1, failed: 1 } });
      expect(ended.items![0]).toMatchObject({ state: 'failed', error: { code: 'rate_limited' } });
      expect(ended.items![0]!.retry).toBeNull();
      const record = await stored();
      expect(record.failures).toEqual([expect.objectContaining({ key: expect.any(String), url: expect.any(String), attempts, errorCode: 'rate_limited', skipped: attempts === 3 })]);
      expect(record.checkFailures).toBeNull();
    }
    expect(reads).toBe(6);

    const [after] = await service.startRun({ trigger: 'manual', subscriptionIds: [id] });
    expect(await waitForJobSettled(workspace.jobs, after!.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });
    expect(reads).toBe(7);

    const record = await stored();
    const rows = collectionRecord(PRODUCT_SOURCES, 'rss', await service.itemFailures(id), [], []);
    expect(rows).toEqual([expect.objectContaining({
      kind: 'skipped',
      key: (record.failures as Array<{ key: string }>)[0]!.key,
      url: feeds.url('/a.xml'),
      attempts: 3,
      skippedBy: 'limit',
    })]);
  });
});

describe('exchanging a Vault with YouTube and RSS (R11-T7)', () => {
  it('exports, imports, merges and replaces a Vault holding both types', async () => {
    feeds.set('/feed.xml', { body: rss2('【合成】部落格', BLOG.slice(0, 2)) });
    const root = await temp();
    const a = await machine('A', root);
    const b = await machine('B', root);
    const c = await machine('C', root);

    const youtubeOnly = await workspaceOf(c);

    const workspace = await workspaceOf(a);
    await subscribe(workspace, feeds.url('/feed.xml'));
    await mkdir(a.exports, { recursive: true });
    const file = await exportFile(workspace, path.join(a.exports, 'both.zip'));
    const reader = await openPackage(file, PRODUCT_SOURCES);
    expect(reader.manifest.files.map((entry: { path: string }) => entry.path)).toEqual(expect.arrayContaining(['settings/rss-subscriptions.json', 'settings/youtube-channels.json']));
    reader.close();
    const ids = async (vault: string) => (await everyDocument(memoryCatalogVault(new VaultFileWriter(vault, PRODUCT_SOURCES)))).map((document) => document.id).sort();

    const created = await importNewVault({ log: recordingLog(), sources: PRODUCT_SOURCES, packageFile: file, folder: b.vault, createdBy: 'XR Collector test' });
    await new VaultSelection(b.profile).write(created);
    expect(await ids(created)).toEqual(await ids(a.vault));

    const { preview } = await importFile(youtubeOnly, file);
    expect(preview).toMatchObject({ merge: { documents: { added: 2 }, subscriptions: { added: 1 } } });
    expect(await ids(c.vault)).toEqual(await ids(a.vault));
    expect((await youtubeOnly.subscriptions.of('rss')!.list()).map((row) => row.title)).toEqual(['【合成】部落格']);

    const replacing = await machine('D', root);
    const fresh = await workspaceOf(replacing);
    await importFile(fresh, file, 'replace');
    expect(await ids(replacing.vault)).toEqual(await ids(a.vault));
  });

  it('queues, restores and shows RSS additions with different path case independently while deduplicating host case and YouTube handles', async () => {
    const rssHeld = rssPlugin(async (url, context) => {
      await new Promise<void>((_resolve, reject) => {
        if (context.signal?.aborted) { reject(context.signal.reason); return; }
        context.signal?.addEventListener('abort', () => reject(context.signal!.reason), { once: true });
      });
      return fetchFeed(url, context.signal);
    });
    const a = await machine('A', await temp());
    await seed(a.vault);
    const jobsDir = path.join(a.profile, 'jobs');
    const firstRecords = await openJobRecords(jobsDir, PRODUCT_SOURCES, { log: recordingLog() });
    const first = await open(a, { jobStore: firstRecords.jobs, plugins: [...youtubePlugins(), rssHeld] });
    const rss = first.subscriptions.of('rss')!;

    const upper = await rss.add(feeds.url('/Feed'));
    const lower = await rss.add(feeds.url('/feed'));
    const sameUpperHost = await rss.add(feeds.url('/Feed').replace(/^http:\/\/127\.0\.0\.1/u, 'HTTP://127.0.0.1'));
    expect(upper.deduplicated).toBe(false);
    expect(lower.deduplicated).toBe(false);
    expect(lower.job.id).not.toBe(upper.job.id);
    expect(sameUpperHost.deduplicated).toBe(true);
    expect(sameUpperHost.job.id).toBe(upper.job.id);

    const yt = first.subscriptions.of('youtube')!;
    const ytUpper = await yt.add('https://www.YouTube.com/@One');
    const ytLower = await yt.add('https://www.youtube.com/@one');
    expect(ytLower.deduplicated).toBe(true);
    expect(ytLower.job.id).toBe(ytUpper.job.id);

    await first.close();
    await firstRecords.close();

    feeds.set('/Feed', { status: 404, body: '' });
    feeds.set('/feed', { status: 404, body: '' });
    const secondRecords = await openJobRecords(jobsDir, PRODUCT_SOURCES, { log: recordingLog() });
    const restarted = await open(a, { jobStore: secondRecords.jobs, plugins: plugins() });
    await restarted.jobs.resume();
    const settledUpper = await waitForJobSettled(restarted.jobs, upper.job.id);
    const settledLower = await waitForJobSettled(restarted.jobs, lower.job.id);
    expect(settledUpper.state).toBe('failed');
    expect(settledLower.state).toBe('failed');
    const overview = await restarted.jobs.overview();
    const failedUrls = overview.failed.filter((entry) => entry.type === 'rss').map((entry) => entry.url).sort();
    expect(failedUrls).toEqual([feeds.url('/Feed'), feeds.url('/feed')].sort());
    await restarted.close();
    await secondRecords.close();
  });
});
