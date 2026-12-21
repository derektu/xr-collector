// Broken, the Activity and Jobs pages and Agents read wrong activity or job data.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { DocumentVault } from '../../../../src/shared/documents/document-vault.js';
import { EMPTY_LISTING, withoutDocumentChanges } from '../../../support/document-vault-stubs.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { CollectionJob } from '../../../../src/shared/jobs/job-types.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import { createJobManager } from '../../../support/job-manager.js';
import { memoryJobRecords } from '../../../../src/app/runtime/job-records.js';
import { startCollectorServer } from '../../../../src/transport/server/collector-server.js';
import { UnavailableTranscriptSearch } from '../../../../src/domain/search/managed-transcript-search.js';
import type { ActivityAccess } from '../../../../src/shared/activity/activity-types.js';
import { createTestHttpApp } from '../../../support/api-routes.js';
import { youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import { transcriptOf } from '../../../support/youtube-documents.js';
import { withYouTube } from '../../../support/youtube-sources.js';
import { eventually } from '../../../support/wait.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { recordingLog } from '../../../support/log.js';
import { UNUSED_EXTENSION } from '../../../support/extension.js';

const VAULT = '/vaults/http';
const VAULT_ID = 'vault-id';
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function services(failures: CollectorError[] = []) {
  let saved: SavedDocument | null = null;
  const vault: DocumentVault = {
    sources: PRODUCT_SOURCES,
    getByKey: async () => saved,
    add: async (document) => {
      const input = transcriptOf(document);
      const added: SavedDocument = {
        id: `youtube:${input.videoId}`, type: 'Transcript', sourceType: 'youtube', title: input.title, sourceUrl: input.sourceUrl,
        sourceId: input.videoId, publisher: { id: null, name: 'HTTP 頻道' }, publishedAt: null, collectedAt: '2026-10-15T00:00:00.000Z', updatedAt: '2026-10-15T00:00:00.000Z', status: 'published', contentExtent: 'full',
        details: { languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual' }, bodyMarkdown: input.bodyMarkdown,
      };
      saved = added;
      return added;
    },
    ...EMPTY_LISTING,
    read: async () => saved,
    ...withoutDocumentChanges(),
  };
  const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() });
  const store = records.jobs;
  const documents = new DocumentService(vault, { index: async () => undefined }, { log: recordingLog() });
  const jobs = createJobManager({
    log: recordingLog(),
    vaultPath: VAULT, vaultId: VAULT_ID, store, sources: PRODUCT_SOURCES, documents,
    plugins: [youtubePlugin({
      resolveChannel: async () => { throw new CollectorError('invalid_subscription', '無法辨認'); },
      discover: async () => [],
      capture: async (video) => {
        const failure = failures.shift();
        if (failure) throw failure;
        return {
          videoId: video.videoId, sourceUrl: video.canonicalUrl, title: 'HTTP 影片', channelId: null, channelTitle: 'HTTP 頻道',
          publishedAt: null, languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual', bodyMarkdown: '正文',
        };
      },
    })],
  });
  const activity: ActivityAccess = {
    query: (query) => records.views.query(query, { vaultPath: VAULT }),
    summary: (query) => records.views.summary(query, { vaultPath: VAULT }),
    group: (groupId, limit, cursor, severity) => records.views.group(groupId, { vaultPath: VAULT }, limit, cursor, severity),
    health: () => records.views.health(),
  };
  return { documents, jobs, store, activity };
}

async function settled(app: Awaited<ReturnType<typeof createTestHttpApp>>, id: string, headers: Record<string, string> = {}): Promise<CollectionJob> {
  return eventually(async () => {
    const job = (await app.inject({ method: 'GET', url: `/api/jobs/${id}`, headers })).json().job as CollectionJob;
    expect(job.state).not.toMatch(/^(queued|running)$/u);
    return job;
  });
}

describe('activity and job routes (A-T8, A-T10)', () => {
  it('serves the summary and exact group detail (A4-A5)', async () => {
    const { documents, jobs, store, activity } = services();
    for (let index = 0; index < 2; index += 1) {
      store.event({
        severity: 'debug', eventType: 'job.started', message: '開始。', vaultPath: VAULT, jobId: `check-${index}`,
        sourceType: 'youtube', sourceId: 'UC-summary', subscriptionId: 'UC-summary', sourceTitle: '摘要頻道', trigger: 'scheduled',
      });
      store.event({
        severity: 'info', eventType: 'job.completed', message: '沒有新影片。', vaultPath: VAULT, jobId: `check-${index}`,
        sourceType: 'youtube', sourceId: 'UC-summary', subscriptionId: 'UC-summary', sourceTitle: '摘要頻道', trigger: 'scheduled', outcome: 'empty',
        check: { trigger: 'scheduled', result: 'empty', created: 0, existing: 5, failed: 0, skipped: 0 },
      });
    }
    const ui = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs, activity } });
    cleanups.push(() => ui.close());
    const query = '/api/activity?view=summary&sourceType=youtube&subscriptionId=UC-summary&limit=1';
    const uiPage = (await ui.inject({ method: 'GET', url: query })).json();
    expect(uiPage.entries[0]).toMatchObject({ kind: 'check', count: 2, existing: 5, result: 'empty' });
    const groupId = uiPage.entries[0].groupId;
    const detail = await ui.inject({ method: 'GET', url: `/api/activity/groups/${encodeURIComponent(groupId)}?limit=1` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ checks: [{ events: expect.any(Array) }], nextCursor: expect.any(String) });
    expect(detail.json().checks[0].events.map((event: { eventType: string }) => event.eventType).sort()).toEqual(['job.completed', 'job.started']);
    const next = await ui.inject({ method: 'GET', url: `/api/activity/groups/${encodeURIComponent(groupId)}?limit=1&cursor=${encodeURIComponent(detail.json().nextCursor)}` });
    expect(next.json().checks).toHaveLength(1);
    const debugDetail = (await ui.inject({ method: 'GET', url: `/api/activity/groups/${encodeURIComponent(groupId)}?severity=debug` })).json();
    expect(debugDetail.checks.every((check: { events: Array<{ eventType: string }> }) => check.events.map((event) => event.eventType).join() === 'job.started')).toBe(true);
    expect((await ui.inject({ method: 'GET', url: '/api/activity/groups/unknown' })).statusCode).toBe(410);
  });

  it('names the shape of each activity page in view, including a summary query that names a job', async () => {
    const { documents, jobs, store, activity } = services();
    store.event({
      severity: 'info', eventType: 'job.completed', message: '沒有新影片。', vaultPath: VAULT, jobId: 'check-0',
      sourceType: 'youtube', sourceId: 'UC-view', subscriptionId: 'UC-view', sourceTitle: '格式頻道', trigger: 'scheduled', outcome: 'empty',
      check: { trigger: 'scheduled', result: 'empty', created: 0, existing: 1, failed: 0, skipped: 0 },
    });
    const ui = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs, activity } });
    cleanups.push(() => ui.close());
    const read = async (query: string) => (await ui.inject({ method: 'GET', url: `/api/activity?${query}` })).json();

    for (const query of ['limit=10', 'view=raw&limit=10']) {
      const page = await read(query);
      expect(page.view).toBe('raw');
      expect(page.events).toHaveLength(1);
    }
    const summary = await read('view=summary&limit=10');
    expect(summary.view).toBe('summary');
    expect(summary.entries).toHaveLength(1);
    const forJob = await read('view=summary&jobId=check-0&limit=10');
    expect(forJob.view).toBe('raw');
    expect(forJob.events).toHaveLength(1);
    expect(forJob.entries).toBeUndefined();
  });

  it('stays readable before a Vault is chosen', async () => {
    const { documents, jobs, activity } = services();
    const notReady = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs, activity }, device: { notReady: () => '尚未設定 Vault。' } });
    cleanups.push(() => notReady.close());
    expect((await notReady.inject({ method: 'GET', url: '/api/documents' })).statusCode).toBe(503);
    expect((await notReady.inject({ method: 'GET', url: '/api/activity' })).statusCode).toBe(200);
    const health = (await notReady.inject({ method: 'GET', url: '/api/health' })).json();
    expect(health.activityLog).toMatchObject({ dropped: 0 });
  });

  it('answers the activity, job summary and retry routes for an authorized Agent, and rejects malformed queries', async () => {
    const { documents, jobs, activity } = services([new CollectorError('no_subtitles', '這支影片沒有可取得的既有字幕。')]);
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs, activity }, listener: { agentAuthorize: acceptsBearer('agent-token-for-tests') } });
    cleanups.push(() => app.close());
    const headers = { authorization: 'Bearer agent-token-for-tests' };
    expect((await app.inject({ method: 'GET', url: '/api/activity' })).statusCode).toBe(401);

    const submitted = (await app.inject({ method: 'POST', url: '/api/items', headers, payload: { url: 'https://youtu.be/kkkkkkkkkkk' } })).json();
    const failed = await settled(app, submitted.job.id, headers);
    expect(failed.state).toBe('failed');
    const retry = await app.inject({ method: 'POST', url: `/api/jobs/${failed.id}/retry`, headers });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toMatchObject({ deduplicated: false, job: { retryOf: failed.id } });
    await settled(app, retry.json().job.id, headers);
    const retriedDone = await app.inject({ method: 'POST', url: `/api/jobs/${retry.json().job.id}/retry`, headers });
    expect([retriedDone.statusCode, retriedDone.json().error.code]).toEqual([409, 'job_not_retryable']);
    expect((await app.inject({ method: 'POST', url: '/api/jobs/nope/retry', headers })).statusCode).toBe(404);

    const page = (await app.inject({ method: 'GET', url: `/api/activity?jobId=${failed.id}&limit=2`, headers })).json();
    expect(page).toMatchObject({ view: 'raw', retentionDays: 30, nextCursor: expect.any(String) });
    const summary = (await app.inject({ method: 'GET', url: '/api/jobs/summary?since=2000-01-01T00:00:00Z', headers })).json();
    expect(summary.summary).toMatchObject({ active: 0, completed: 1, failed: 0 });

    for (const query of ['severity=fatal', 'severity=', 'eventType=Bad-Type', 'since=2026-10-15', 'until=yesterday', 'limit=0', 'limit=101', 'unknown=1', '=1', '=1&bogus=2', 'cursor=garbage', `jobId=${'x'.repeat(201)}`, 'severity=info&severity=error']) {
      const response = await app.inject({ method: 'GET', url: `/api/activity?${query}`, headers });
      expect(response.statusCode, query).toBe(400);
      expect(response.json().error.code).toBe('invalid_request');
    }
    for (const query of ['=1', '=1&bogus=2']) {
      const response = await app.inject({ method: 'GET', url: `/api/activity/groups/any?${query}`, headers });
      expect(response.statusCode, query).toBe(400);
      expect(response.json().error.code).toBe('invalid_request');
    }
    expect((await app.inject({ method: 'GET', url: '/api/jobs/summary?since=today', headers })).statusCode).toBe(400);
  });

  it('serves every device event from a runtime with no Vault yet, masking the Agent token', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-activity-runtime-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const runtime = await startCollectorServer({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      profilePath: root,
      workspace: withYouTube({
        capture: { capture: async () => { throw new Error('unused'); } } as never,
        channelSource: { resolve: async () => { throw new Error('unused'); }, listVideos: async () => [] },
        searchLexicon: 'unused', searchData: path.join(root, 'search'), catalogData: path.join(root, 'catalog'), exportFolder: path.join(root, 'exports'), backupFolder: path.join(root, 'backups'),
        createSearch: async () => ({ search: new UnavailableTranscriptSearch('test'), ready: async () => undefined, close: async () => undefined }),
      }),
      agentSettingsFile: path.join(root, 'agent-settings.json'),
      skillPath: path.resolve('skills/xr-collector-agent'), ...UNUSED_EXTENSION, uiPort: 0,
    });
    cleanups.push(() => runtime.close());
    const { connection: { token, url } } = await (await fetch(`${runtime.listeners.ui.url}/api/device/agent/connection`)).json() as { connection: { token: string; url: string } };
    const today = new Date().toISOString();
    await mkdir(path.join(root, 'jobs', 'events'), { recursive: true });
    await writeFile(path.join(root, 'jobs', 'events', `${today.slice(0, 10)}.jsonl`), `${JSON.stringify({
      eventId: 'old-vault', timestamp: today, severity: 'error', eventType: 'vault.transfer_failed',
      message: `合併失敗 token ${token}`, vaultPath: '/vaults/elsewhere', jobId: null,
    })}\n`);

    const ui = await fetch(`${runtime.listeners.ui.url}/api/activity`);
    expect(ui.status).toBe(200);
    const body = await ui.json() as { events: Array<{ eventId: string; message: string }> };
    expect(body.events.map((event) => event.eventId)).toEqual(['old-vault']);
    expect(body.events[0]!.message).not.toContain(token);
    const agent = await fetch(`${url}/api/activity`, { headers: { authorization: `Bearer ${token}` } });
    expect(agent.status).toBe(200);
  });
});
