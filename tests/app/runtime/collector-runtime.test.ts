// Broken, a request reaches a closed Vault, the UI and the Agent see different work, accepted work stops when its client
// disconnects, a Vault export carries the Agent key, a forced quit recaptures saved videos, or a restart opens another Vault
// than the one set up.
import { memoryCatalogVault } from '../../support/document-vault-stubs.js';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCursor, type Change, type ChangeBatch } from '../../../src/shared/api/changes.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { SearchResponse, SearchStatus, TranscriptSearch } from '../../../src/shared/api/search-types.js';
import type { BuildInfo, DeviceUpdateStatus } from '../../../src/shared/api/update-types.js';
import type { Pacing, PacingEvent } from '../../../src/domain/pacing/pacing-gate.js';
import type { UpdateAccess } from '../../../src/domain/updates/types.js';
import { startCollectorServer, type CollectorServer, type CollectorServerOptions } from '../../../src/transport/server/collector-server.js';
import { CollectorRuntime, type RuntimeServices } from '../../../src/app/runtime/collector-runtime.js';
import { writeVaultMarker } from '../../../src/domain/vault/vault-directory.js';
import { VaultSelection } from '../../../src/domain/vault/vault-selection.js';
import { manifestOf, packageBytes, zipEntries } from '../../support/package-fixtures.js';
import { UnavailableTranscriptSearch } from '../../../src/domain/search/managed-transcript-search.js';
import { readEventFiles } from '../../support/event-files.js';
import type { CapturedTranscript, DiscoveredYouTubeVideo } from '../../../src/domain/sources/youtube/adapter.js';
import { withYouTube, type YouTubeTestSources } from '../../support/youtube-sources.js';
import { transcriptDocument } from '../../support/youtube-documents.js';
import { eventually } from '../../support/wait.js';
import { IDLE_CHILD_SOURCE } from '../../support/idle-process.js';
import { portBelowEphemeralRange } from '../../support/ports.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { apiRouteLines } from '../../support/api-routes.js';
import { recordingLog } from '../../support/log.js';
import { UNUSED_EXTENSION } from '../../support/extension.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const runtimeChannel = { id: 'UC-runtime', title: 'Runtime', url: 'https://www.youtube.com/channel/UC-runtime' };

async function connectionOf(runtime: CollectorServer): Promise<{ url: string; token: string }> {
  const response = await fetch(`${runtime.listeners.ui.url}/api/device/agent/connection`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { connection: { url: string; token: string } }).connection;
}

async function vaultSetupOf(runtime: CollectorServer): Promise<ReturnType<RuntimeServices['vaultSetup']['status']>> {
  const response = await fetch(`${runtime.listeners.ui.url}/api/vault/setup`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { vault: ReturnType<RuntimeServices['vaultSetup']['status']> }).vault;
}

async function options(
  capture: NonNullable<YouTubeTestSources['capture']>,
  search?: TranscriptSearch,
  resolve: (url: string) => Promise<typeof runtimeChannel> = async () => runtimeChannel,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-runtime-test-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const closeSearch = vi.fn(async () => undefined);
  const vaultPath = path.join(root, 'vault');
  const profilePath = path.join(root, 'profile');
  await mkdir(profilePath);
  return {
    closeSearch,
    root,
    vaultPath,
    value: {
      profilePath,
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      explicitVaultPath: vaultPath,
      workspace: withYouTube({
        capture,
        channelSource: {
          resolve,
          listVideos: async () => [],
        },
        searchLexicon: 'unused', searchData: path.join(root, 'search'), catalogData: path.join(root, 'catalog'), exportFolder: path.join(root, 'exports'), backupFolder: path.join(root, 'backups'),
        createSearch: async () => ({ search: search ?? new UnavailableTranscriptSearch('test'), ready: async () => undefined, close: closeSearch }),
      }),
      agentSettingsFile: path.join(root, 'agent-settings.json'),
      skillPath: path.resolve('skills/xr-collector-agent'), ...UNUSED_EXTENSION,
      uiPort: 0,
    } satisfies CollectorServerOptions,
  };
}

describe('CollectorRuntime', () => {
  it('serves authenticated Not Ready status without creating Vault services', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-runtime-not-ready-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const agentSettingsFile = path.join(root, 'agent-settings.json');
    let loginEnabled = false;
    const loginStartup = {
      status: async () => ({ supported: true, enabled: loginEnabled, state: loginEnabled ? 'enabled' as const : 'disabled' as const, message: 'test' }),
      update: async (enabled: boolean) => { loginEnabled = enabled; return loginStartup.status(); },
    };
    const buildInfo: BuildInfo = {
      schemaVersion: 1, kind: 'packaged', version: '0.7.0', builtAt: '2026-10-25T09:00:00.000Z',
      commit: '1234567890123456789012345678901234567890', buildId: 'fixture-build',
      target: 'darwin-arm64', sourceDirty: false,
    };
    const runtime = await startCollectorServer({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      buildInfo,
      profilePath: root, workspace: null, agentSettingsFile,
      skillPath: path.resolve('skills/xr-collector-agent'), ...UNUSED_EXTENSION, uiPort: 0, loginStartup,
    });
    cleanups.push(() => runtime.close());
    expect(runtime.status()).toMatchObject({
      state: 'not_ready', vaultPath: null,
      message: expect.stringContaining('Onboarding'),
    });
    const uiBuildInfo = await fetch(`${runtime.listeners.ui.url}/api/device/build-info`);
    expect(uiBuildInfo.status).toBe(200);
    expect(await uiBuildInfo.json()).toEqual({ buildInfo });
    const uiHealth = await fetch(`${runtime.listeners.ui.url}/api/health?probe=1`);
    expect(uiHealth.status).toBe(200);
    expect(await uiHealth.json()).toMatchObject({ status: 'unavailable', runtime: { state: 'not_ready', vaultPath: null } });
    expect((await fetch(`${runtime.listeners.ui.url}/api/documents`)).status).toBe(503);
    expect((await fetch(`${runtime.listeners.ui.url}/api/device/agent/connection`)).status).toBe(200);
    const pacing = await fetch(`${runtime.listeners.ui.url}/api/pacing`);
    expect(pacing.status).toBe(200);
    expect(await pacing.json()).toEqual({ groups: [] });

    const connection = await connectionOf(runtime);
    expect((await fetch(`${connection.url}/api/health`)).status).toBe(401);
    expect((await fetch(`${connection.url}/api/health`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const agentBuildInfo = await fetch(`${connection.url}/api/device/build-info`, { headers: { authorization: `Bearer ${connection.token}` } });
    expect(agentBuildInfo.status).toBe(200);
    expect(await agentBuildInfo.json()).toEqual({ buildInfo });
    const agentHealth = await fetch(`${connection.url}/api/health`, { headers: { authorization: `Bearer ${connection.token}` } });
    expect(agentHealth.status).toBe(200);
    expect(await agentHealth.json()).toMatchObject({
      status: 'unavailable', runtime: { instanceId: runtime.instanceId },
    });
    const uiLogin = await fetch(`${runtime.listeners.ui.url}/api/device/login-startup`);
    expect(await uiLogin.json()).toMatchObject({ loginStartup: { enabled: false, state: 'disabled' } });
    const agentLogin = await fetch(`${connection.url}/api/device/login-startup`, {
      method: 'PUT', headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(await agentLogin.json()).toMatchObject({ loginStartup: { enabled: true, state: 'enabled' } });
    expect(await (await fetch(`${runtime.listeners.ui.url}/api/device/login-startup`)).json()).toMatchObject({ loginStartup: { enabled: true } });
    const blocked = await fetch(`${connection.url}/api/items`, {
      method: 'POST', headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=runtime0001' }),
    });
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({ error: { code: 'vault_not_ready', message: expect.stringContaining('Onboarding') } });
    expect(await readdir(root)).toEqual(['agent-settings.json', 'extension', 'extension-settings.json']);
  });

  it('reports a missing selected Vault as Not Ready without falling back', async () => {
    const setup = await options({ capture: vi.fn() });
    const { explicitVaultPath: _explicit, ...selected } = setup.value;
    await writeFile(path.join(setup.value.profilePath, 'vault-selection.json'), JSON.stringify({ path: setup.vaultPath }));
    const runtime = await startCollectorServer(selected);
    cleanups.push(() => runtime.close());
    expect(runtime.status()).toMatchObject({
      state: 'not_ready', vaultPath: null,
      message: expect.stringContaining('找不到先前使用的知識庫目錄'),
    });
    expect(await vaultSetupOf(runtime)).toMatchObject({ state: 'not_ready', failure: { path: setup.vaultPath } });
    const entries = await readdir(setup.value.profilePath);
    expect(entries).toContain('vault-selection.json');
    expect(entries).not.toContain('vault');
    expect(entries.some((entry) => entry.startsWith('search'))).toBe(false);
  });

  it('records login launch and setting changes as device-wide activity', async () => {
    const setup = await options({ capture: vi.fn() });
    let enabled = false;
    const loginStartup = {
      status: async () => ({ supported: true, enabled, state: enabled ? 'enabled' as const : 'disabled' as const, message: 'test' }),
      update: async (next: boolean) => { enabled = next; return loginStartup.status(); },
    };
    const runtime = await startCollectorServer({ ...setup.value, loginStartup, startedAtLogin: true });
    cleanups.push(() => runtime.close());
    const changed = await fetch(`${runtime.listeners.ui.url}/api/device/login-startup`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    });
    expect(changed.status).toBe(200);
    await eventually(async () => {
      const activity = await (await fetch(`${runtime.listeners.ui.url}/api/activity?limit=20`)).json() as { events: Array<{ eventType: string; vaultPath: string | null; jobId: string | null }> };
      const deviceEvents = activity.events.filter((event) => event.eventType.startsWith('device.login_startup'));
      expect(deviceEvents.map((event) => event.eventType)).toEqual(expect.arrayContaining([
        'device.login_startup_launched', 'device.login_startup_enabled',
      ]));
      expect(deviceEvents.every((event) => event.vaultPath === null && event.jobId === null)).toBe(true);
    });
  });

  it('records a refused login startup change as a device-wide warning', async () => {
    const setup = await options({ capture: vi.fn() });
    const loginStartup = {
      status: async () => ({ supported: true, enabled: false, state: 'requires_approval' as const, message: 'test' }),
      update: async () => { throw new CollectorError('login_startup_requires_approval', '需要在系統設定核准。'); },
    };
    const runtime = await startCollectorServer({ ...setup.value, loginStartup });
    cleanups.push(() => runtime.close());
    const refused = await fetch(`${runtime.listeners.ui.url}/api/device/login-startup`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    });
    expect(refused.ok).toBe(false);
    await eventually(async () => {
      const activity = await (await fetch(`${runtime.listeners.ui.url}/api/activity?eventType=device.login_startup_failed`)).json() as { events: Array<{ severity: string; errorCode?: string; vaultPath: string | null }> };
      expect(activity.events).toEqual([expect.objectContaining({ severity: 'warning', errorCode: 'login_startup_requires_approval', vaultPath: null })]);
    });
  });

  it('serves the same routes on the UI and Agent listeners, except the page log only the UI writes', async () => {
    const setup = await options({ capture: vi.fn() });
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    expect(runtime.status()).toMatchObject({ state: 'ready' });
    const ui = apiRouteLines(runtime.listeners.ui.app.printRoutes({ commonPrefix: false }));
    const agent = apiRouteLines(runtime.listeners.agent!.app.printRoutes({ commonPrefix: false }));
    expect(ui).toContain('/api/subscriptions/:type/:id (PATCH, DELETE, GET, HEAD)');
    expect(ui).toContain('/api/jobs/:id/retry (POST)');
    expect(ui).toContain('/api/device/log (POST)');
    expect(agent).toEqual(ui.filter((line) => line !== '/api/device/log (POST)'));
  });

  it('shares one workspace with UI and Agent and keeps accepted collection alive after client disconnect', async () => {
    let release!: (capture: CapturedTranscript) => void;
    const waiting = new Promise<CapturedTranscript>((resolve) => { release = resolve; });
    const capture = vi.fn(async () => waiting);
    const setup = await options({ capture });
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    expect(runtime.status()).toMatchObject({ state: 'ready', profilePath: setup.value.profilePath, vaultPath: setup.vaultPath });

    const connection = await connectionOf(runtime);
    const client = spawn(process.execPath, ['-e', `
      ${IDLE_CHILD_SOURCE};
      const target = new URL(${JSON.stringify(`${connection.url}/api/items`)});
      const body = JSON.stringify({url:'https://www.youtube.com/watch?v=runtime0001'});
      const request = require('node:http').request(target, {method:'POST', headers:{authorization:${JSON.stringify(`Bearer ${connection.token}`)},'content-type':'application/json','content-length':Buffer.byteLength(body)}});
      request.end(body);
    `], { stdio: 'ignore' });
    const clientExited = new Promise<void>((resolve, reject) => {
      client.once('exit', () => resolve());
      client.once('error', reject);
    });
    const endClient = async () => {
      if (client.exitCode === null && client.signalCode === null) client.kill();
      await clientExited;
    };
    cleanups.push(endClient);
    const captured: CapturedTranscript = {
      videoId: 'runtime0001', sourceUrl: 'https://www.youtube.com/watch?v=runtime0001',
      title: 'Disconnected client', channelId: null, channelTitle: 'Runtime', publishedAt: null,
      languageCode: 'en', languageName: 'English', subtitleKind: 'manual', bodyMarkdown: 'Completed after disconnect.',
    };
    let jobId: string;
    try {
      await eventually(() => expect(capture).toHaveBeenCalledOnce());
      await endClient();
      const ui = await fetch(`${runtime.listeners.ui.url}/api/items`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: captured.sourceUrl }),
      });
      expect(ui.status).toBe(202);
      const accepted = await ui.json() as { job: { id: string; state: string }; deduplicated: boolean };
      expect(accepted).toMatchObject({ deduplicated: true, job: { state: 'running' } });
      jobId = accepted.job.id;
    } finally {
      release(captured);
    }
    await eventually(async () => {
      const response = await fetch(`${connection.url}/api/jobs/${jobId}`, { headers: { authorization: `Bearer ${connection.token}` } });
      const { job } = await response.json();
      expect(job).toMatchObject({ state: 'completed', result: { outcome: 'created', documentId: 'youtube:runtime0001' } });
    });
    expect(capture).toHaveBeenCalledOnce();
    const documents = await fetch(`${connection.url}/api/documents`, { headers: { authorization: `Bearer ${connection.token}` } });
    expect((await documents.json()).documents).toHaveLength(1);

    expect((await fetch(`${runtime.listeners.ui.url}/api/documents`)).status).toBe(200);
    await runtime.close();
    expect(runtime.status().state).toBe('stopped');
    expect(setup.closeSearch).toHaveBeenCalledOnce();
  });

  it('resumes the work of a killed process without capturing saved videos again', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'xr-runtime-kill-'));
    cleanups.push(() => rm(profile, { recursive: true, force: true }));
    const vaultPath = path.join(profile, 'vault');
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/app/runtime/fixtures/killed-runtime.ts'), profile, vaultPath], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('holding')) resolve();
      });
      child.once('exit', (code) => reject(new Error(`fixture exited ${code}: ${output}`)));
    });
    child.kill('SIGKILL');
    await exited;
    const [savedJob, heldJob] = JSON.parse(output.split('\n').find((line) => line.startsWith('jobs '))!.slice(5)) as [string, string];

    const capture = vi.fn(async (video: { videoId: string; canonicalUrl: string }) => ({
      videoId: video.videoId, sourceUrl: video.canonicalUrl, title: `Video ${video.videoId}`, channelId: null,
      channelTitle: 'Runtime', publishedAt: null, languageCode: 'en', languageName: 'English',
      subtitleKind: 'manual' as const, bodyMarkdown: 'Body.',
    }));
    const setup = await options({ capture });
    const runtime = await startCollectorServer({ ...setup.value, profilePath: profile, explicitVaultPath: vaultPath });
    cleanups.push(() => runtime.close());
    await eventually(async () => {
      const job = (await (await fetch(`${runtime.listeners.ui.url}/api/jobs/${heldJob}`)).json()).job;
      expect(job).toMatchObject({ state: 'completed', result: { outcome: 'created' }, recovery: { resumedCount: 1, uncleanStops: 1 } });
    });
    expect((await (await fetch(`${runtime.listeners.ui.url}/api/jobs/${savedJob}`)).json()).job).toMatchObject({ state: 'completed' });
    expect(capture.mock.calls.map(([video]) => video.videoId)).toEqual(['killheld001']);
    expect((await (await fetch(`${runtime.listeners.ui.url}/api/documents`)).json()).documents).toHaveLength(2);
  });

  it('closes the workspace when a later listener fails to start', async () => {
    const setup = await options({ capture: vi.fn() });
    await expect(startCollectorServer({ ...setup.value, uiPort: -1 })).rejects.toThrow();
    expect(setup.closeSearch).toHaveBeenCalledOnce();
  });

  it('keeps its private Agent credential when the same profile restarts', async () => {
    const setup = await options({ capture: vi.fn() });
    const first = await startCollectorServer(setup.value);
    const firstConnection = await connectionOf(first);
    await first.close();

    const second = await startCollectorServer(setup.value);
    cleanups.push(() => second.close());
    const secondConnection = await connectionOf(second);
    expect(secondConnection.token).toBe(firstConnection.token);

    const health = await fetch(`${secondConnection.url}/api/health`, {
      headers: { authorization: `Bearer ${secondConnection.token}` },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ runtime: { instanceId: second.instanceId } });
  });

  it('adds a previewed channel with the target its preview resolved, and resolves an address nobody previewed', async () => {
    const resolve = vi.fn(async () => runtimeChannel);
    const setup = await options({ capture: vi.fn() }, undefined, resolve);
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    const post = (route: string, body: unknown) => fetch(`${runtime.listeners.ui.url}${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const addAndWait = async (url: string) => {
      const job = (await (await post('/api/subscriptions', { url })).json()).job.id as string;
      await eventually(async () => {
        expect((await (await fetch(`${runtime.listeners.ui.url}/api/jobs/${job}`)).json()).job.state).toBe('completed');
      });
    };

    const preview = (await (await post('/api/subscription-previews', { url: '@runtime' })).json()).preview;
    await addAndWait(preview.target.url);
    expect(resolve).toHaveBeenCalledTimes(1);

    await addAndWait('https://www.youtube.com/@another');
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('names a previewed channel from acceptance while it waits behind another subscription request', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const other = { id: 'UC-other', title: 'Other', url: 'https://www.youtube.com/channel/UC-other' };
    const resolve = vi.fn(async (url: string) => {
      if (!url.includes('@other')) return runtimeChannel;
      await held;
      return other;
    });
    const setup = await options({ capture: vi.fn() }, undefined, resolve);
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(async () => { release(); await runtime.close(); });
    const post = (route: string, body: unknown) => fetch(`${runtime.listeners.ui.url}${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    const preview = (await (await post('/api/subscription-previews', { url: '@runtime' })).json()).preview;
    const blocking = (await (await post('/api/subscriptions', { url: 'https://www.youtube.com/@other' })).json()).job.id as string;
    await eventually(async () => {
      expect((await (await fetch(`${runtime.listeners.ui.url}/api/jobs/${blocking}`)).json()).job.state).toBe('running');
    });
    const accepted = await post('/api/subscriptions', { url: preview.target.url });
    expect(accepted.status).toBe(202);
    const job = (await accepted.json()).job;
    expect(job).toMatchObject({ state: 'queued', source: { title: 'Runtime' } });
    const { overview } = await (await fetch(`${runtime.listeners.ui.url}/api/jobs/overview`)).json();
    expect(overview.running).toEqual([expect.objectContaining({ jobId: blocking, title: null })]);
    expect(overview.queued).toEqual([expect.objectContaining({ jobId: job.id, role: 'add', title: 'Runtime' })]);
    await eventually(async () => {
      const events = await readEventFiles(path.join(setup.value.profilePath, 'jobs'));
      expect(events.find((event) => event.jobId === job.id && event.eventType === 'job.accepted')).toMatchObject({ sourceTitle: 'Runtime' });
    });

    release();
    await eventually(async () => {
      expect((await (await fetch(`${runtime.listeners.ui.url}/api/jobs/${job.id}`)).json()).job).toMatchObject({
        state: 'completed', result: { subscriptionId: 'UC-runtime' },
      });
    });
    expect(resolve.mock.calls.map(([url]) => url)).toEqual(['https://www.youtube.com/@runtime', 'https://www.youtube.com/@other']);
  });

  it('wires Agent channel and schedule operations to the UI workspace', async () => {
    const setup = await options({ capture: vi.fn() });
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    const connection = await connectionOf(runtime);
    const agent = async (route: string, init?: RequestInit) => fetch(`${connection.url}${route}`, {
      ...init,
      headers: {
        authorization: `Bearer ${connection.token}`,
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
    const added = await agent('/api/subscriptions', {
      method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/@runtime' }),
    });
    expect(added.status).toBe(202);
    const addJob = (await added.json()).job.id as string;
    await eventually(async () => {
      expect((await (await agent(`/api/jobs/${addJob}`)).json()).job).toMatchObject({ state: 'completed', result: { subscriptionId: 'UC-runtime' } });
    });
    const uiChannels = await eventually(async () => {
      const channels = (await (await fetch(`${runtime.listeners.ui.url}/api/subscriptions?type=youtube`)).json()).subscriptions;
      expect(channels).toMatchObject([{
        id: 'UC-runtime', enabled: true, status: 'tracking', documentCount: 0, lastCheckedAt: expect.any(String),
      }]);
      expect((await (await fetch(`${runtime.listeners.ui.url}/api/jobs/overview`)).json()).overview).toMatchObject({
        running: [], queued: [],
      });
      return channels;
    });
    expect((await (await agent('/api/subscriptions?type=youtube')).json()).subscriptions).toEqual(uiChannels);
    const preview = await agent('/api/subscription-previews', { method: 'POST', body: JSON.stringify({ url: '@runtime' }) });
    expect((await preview.json()).preview).toMatchObject({
      type: 'youtube', target: { id: 'UC-runtime' }, subscription: { enabled: true, settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' } },
      settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' }, autoCollection: true,
    });
    expect((await agent('/api/subscriptions/youtube/UC-runtime', {
      method: 'PATCH', body: JSON.stringify({ settings: { intervalMinutes: 60 } }),
    })).status).toBe(200);
    expect((await (await fetch(`${runtime.listeners.ui.url}/api/subscriptions?type=youtube`)).json()).subscriptions[0].settings).toEqual({
      intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published',
    });
    expect((await agent('/api/subscriptions/youtube/UC-runtime', {
      method: 'PATCH', body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    expect((await agent('/api/schedule', {
      method: 'PUT', body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    const disabledSchedule = (await (await fetch(`${runtime.listeners.ui.url}/api/schedule`)).json()).schedule;
    expect(disabledSchedule).toMatchObject({ enabled: false });
    expect(disabledSchedule).not.toHaveProperty('status');
    expect(disabledSchedule).not.toHaveProperty('nextCheck');
    const pausedRun = await agent('/api/subscription-checks', {
      method: 'POST', body: JSON.stringify({ subscriptions: [{ type: 'youtube', id: 'UC-runtime' }] }),
    });
    expect(pausedRun.status).toBe(409);
    expect((await pausedRun.json()).error.code).toBe('subscription_paused');
    const resumed = await agent('/api/subscriptions/youtube/UC-runtime', {
      method: 'PATCH', body: JSON.stringify({ enabled: true }),
    });
    expect(resumed.status).toBe(200);
    const runId = (await resumed.json()).submission.job.id as string;
    await eventually(async () => {
      const current = await agent(`/api/jobs/${encodeURIComponent(runId)}`);
      expect((await current.json()).job).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });
    });
    expect((await agent('/api/subscriptions/youtube/UC-runtime', { method: 'DELETE' })).status).toBe(200);
    expect((await (await fetch(`${runtime.listeners.ui.url}/api/subscriptions?type=youtube`)).json()).subscriptions).toEqual([]);
  });

  it('closes search when workspace schedule startup fails', async () => {
    const setup = await options({ capture: vi.fn() });
    const settings = path.join(setup.vaultPath, 'settings');
    await mkdir(settings, { recursive: true });
    await writeVaultMarker(setup.vaultPath, 'XR Collector test');
    const createSearch = setup.value.workspace.createSearch!;
    setup.value.workspace.createSearch = async (root, statusChanged) => {
      await writeFile(path.join(settings, 'schedule.json'), JSON.stringify({ version: 2, enabled: 'bad' }));
      return createSearch(root, statusChanged);
    };
    await expect(startCollectorServer(setup.value)).rejects.toThrow();
    expect(setup.closeSearch).toHaveBeenCalledOnce();
  });

  it('keeps an accepted rebuild running after its Agent disconnects and its key is reset', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const rebuild = vi.fn(async () => {
      await held;
      order.push('rebuild finished');
    });
    const search: TranscriptSearch = {
      status: () => ({ state: 'ready', indexedDocuments: 0, lastRebuiltAt: null, message: '' }),
      search: async () => ({ hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 }),
      index: async () => undefined,
      remove: async () => undefined,
      rebuild,
    };
    const setup = await options({ capture: vi.fn() }, search);
    setup.closeSearch.mockImplementation(async () => { order.push('vault closed'); });
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    const connection = await connectionOf(runtime);
    const client = spawn(process.execPath, ['-e', `
      ${IDLE_CHILD_SOURCE};
      const request = require('node:http').request(${JSON.stringify(`${connection.url}/api/search/rebuild`)}, {method:'POST', headers:{authorization:${JSON.stringify(`Bearer ${connection.token}`)}}});
      request.end();
    `], { stdio: 'ignore' });
    const clientExited = new Promise<void>((resolve, reject) => {
      client.once('exit', () => resolve());
      client.once('error', reject);
    });
    const endClient = async () => {
      if (client.exitCode === null && client.signalCode === null) client.kill();
      await clientExited;
    };
    cleanups.push(endClient);
    try {
      await eventually(() => expect(rebuild).toHaveBeenCalledOnce());
      await endClient();
      const reset = await fetch(`${runtime.listeners.ui.url}/api/device/agent/key/reset`, { method: 'POST' });
      expect(reset.status).toBe(200);
      const next = (await reset.json()).connection as { url: string; token: string };
      expect(next.token).not.toBe(connection.token);
      expect((await fetch(`${connection.url}/api/health`, { headers: { authorization: `Bearer ${connection.token}` } })).status).toBe(401);
      expect((await fetch(`${next.url}/api/health`, { headers: { authorization: `Bearer ${next.token}` } })).status).toBe(200);
      const closing = runtime.close();
      await eventually(async () => { await expect(fetch(`${next.url}/api/health`)).rejects.toThrow(); });
      expect(setup.closeSearch).not.toHaveBeenCalled();
      release();
      await closing;
      expect(order).toEqual(['rebuild finished', 'vault closed']);
      expect(runtime.status().state).toBe('stopped');
    } finally {
      release();
    }
  });
});

describe('CollectorRuntime start and stop order', () => {
  it('opens the Agent credential, then the Vault, then the listeners, and closes the listeners before the Vault, so no request reaches a closed Vault', async () => {
    const setup = await options({ capture: vi.fn() });
    const steps: string[] = [];
    const settingsSaved = () => access(setup.value.agentSettingsFile).then(() => true, () => false);
    const { uiPort: _port, ...runtimeOptions } = setup.value;
    runtimeOptions.workspace = { ...runtimeOptions.workspace, createSearch: async () => {
      steps.push(`vault opens, credential saved: ${await settingsSaved()}`);
      return { search: new UnavailableTranscriptSearch('test'), ready: async () => undefined, close: async () => { steps.push('vault search closes'); } };
    } };
    let runtime: CollectorRuntime | null = null;
    runtime = await CollectorRuntime.start(runtimeOptions, async (services: RuntimeServices) => {
      steps.push(`listeners start, Vault open: ${services.vault?.transfer.status().vaultPath === setup.vaultPath}, credential open: ${services.agentConnection.listener !== null}`);
      return { close: async () => { steps.push(`listeners close, runtime ${runtime!.status().state}`); } };
    });
    await runtime.close();
    expect(steps).toEqual([
      'vault opens, credential saved: true',
      'listeners start, Vault open: true, credential open: true',
      'listeners close, runtime stopping',
      'vault search closes',
    ]);
  });

  it('serves vaultSetup and runtimeStatus during listen before CollectorRuntime.start resolves, and closes pacing gates on close', async () => {
    const setup = await options({ capture: vi.fn() });
    const { uiPort: _port, explicitVaultPath: _explicit, ...runtimeOptions } = setup.value;
    const pacingClosed = vi.fn(async () => undefined);
    runtimeOptions.workspace = {
      ...runtimeOptions.workspace,
      pacing: [{
        group: 'youtube',
        status: () => ({ state: 'idle', level: 0, waitRangeMs: { min: 0, max: 0 } }),
        subscribe: () => () => undefined,
        close: pacingClosed,
      }],
    };
    let duringListenStatus: ReturnType<RuntimeServices['vaultSetup']['status']> | null = null;
    let duringListenCheck: Awaited<ReturnType<RuntimeServices['vaultSetup']['checkNew']>> | null = null;
    let duringListenSetup: Awaited<ReturnType<RuntimeServices['vaultSetup']['setup']>> | null = null;
    let vaultSetup: RuntimeServices['vaultSetup'] | null = null;

    const runtime = await CollectorRuntime.start(runtimeOptions, async (services: RuntimeServices) => {
      vaultSetup = services.vaultSetup;
      duringListenStatus = services.vaultSetup.status();
      duringListenCheck = await services.vaultSetup.checkNew(setup.root, 'early-vault');
      expect(services.notReady()).not.toBeNull();
      expect(services.runtimeStatus()).toMatchObject({ state: 'not_ready', vaultPath: null });
      duringListenSetup = await services.vaultSetup.setup({ action: 'create', location: setup.root, name: 'early-vault' });
      expect(services.notReady()).toBeNull();
      expect(services.runtimeStatus()).toMatchObject({ state: 'ready', vaultPath: path.join(setup.root, 'early-vault') });
      return { close: async () => undefined };
    });

    expect(duringListenStatus).toMatchObject({ state: 'not_ready', failure: null });
    expect(duringListenCheck).toEqual({ path: path.join(setup.root, 'early-vault'), problem: null });
    expect(duringListenSetup).toMatchObject({ vault: { state: 'ready', vaultPath: path.join(setup.root, 'early-vault') }, documentCount: 0 });
    expect(runtime.status()).toMatchObject({ state: 'ready', vaultPath: path.join(setup.root, 'early-vault') });
    expect(vaultSetup!.status()).toMatchObject({ state: 'ready', vaultPath: path.join(setup.root, 'early-vault') });

    await runtime.close();
    expect(pacingClosed).toHaveBeenCalledOnce();
  });
});

describe('CollectorRuntime Vault setup', () => {
  async function selected(capture = vi.fn()) {
    const setup = await options({ capture });
    const { explicitVaultPath: _explicit, ...value } = setup.value;
    return { ...setup, value, suggested: path.join(setup.root, 'Suggested') };
  }
  async function agentClient(runtime: CollectorServer) {
    const connection = await connectionOf(runtime);
    return (route: string, body?: unknown) => fetch(`${connection.url}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${connection.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('keeps device-only Agent settings out of a Vault export (L33-A2)', async () => {
    const search: TranscriptSearch = {
      status: () => ({ state: 'ready', indexedDocuments: 0, lastRebuiltAt: null }), index: async () => undefined, remove: async () => undefined,
      rebuild: async () => undefined, search: async () => ({ hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 20 }),
    };
    const base = await options({ capture: vi.fn() }, search);
    const { explicitVaultPath: _explicit, ...value } = base.value;
    const setup = { ...base, value };
    await memoryCatalogVault(new VaultFileWriter(setup.vaultPath, PRODUCT_SOURCES)).add(transcriptDocument({
      videoId: 'loginstart1', sourceUrl: 'https://www.youtube.com/watch?v=loginstart1', title: 'Device setting boundary',
      channelId: 'UC-runtime', channelTitle: 'Runtime', publishedAt: null, languageCode: 'en', languageName: 'English',
      subtitleKind: 'manual', bodyMarkdown: 'Body.',
    }));
    await writeVaultMarker(setup.vaultPath, 'XR Collector test');
    await new VaultSelection(setup.value.profilePath).write(setup.vaultPath);
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    const originalAgent = await connectionOf(runtime);
    const configured = await fetch(`${runtime.listeners.ui.url}/api/device/agent/port`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'fixed', port: 65431 }),
    });
    expect(configured.status).toBe(200);

    const exported = path.join(path.dirname(setup.value.profilePath), `${path.basename(setup.value.profilePath)}-vault-export.zip`);
    cleanups.push(() => rm(exported, { force: true }));
    const exportResponse = await fetch(`${runtime.listeners.ui.url}/api/vault/export`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: exported, overwrite: false }),
    });
    expect(exportResponse.status).toBe(200);
    const exportedBytes = await readFile(exported);
    const entries = await zipEntries(exportedBytes);
    const manifest = await manifestOf(exportedBytes);
    const payload = Buffer.concat([...entries.values()]);
    const names = [...entries.keys()];
    const packageLeaks = {
      agentSettingsName: names.some((name) => name.includes('agent-settings.json')),
      agentToken: payload.includes(Buffer.from(originalAgent.token)),
      agentPort: payload.includes(Buffer.from('65431')),
    };
    expect(manifest.files.map((file) => file.path)).not.toContain('agent-settings.json');
    expect(packageLeaks).toEqual({
      agentSettingsName: false, agentToken: false, agentPort: false,
    });
  });

  it('lets an Agent create a Vault while Not Ready, serves the UI immediately and reopens it after restart', async () => {
    const setup = await selected();
    const runtime = await startCollectorServer({ ...setup.value, newVaultLocation: setup.suggested });
    const agent = await agentClient(runtime);
    expect((await (await agent('/api/vault/setup')).json()).vault).toEqual({
      state: 'not_ready', newVault: { location: setup.suggested, name: 'XR Collector' }, failure: null,
    });
    expect((await fetch(`${runtime.listeners.ui.url}/api/documents`)).status).toBe(503);
    const activeConnection = await connectionOf(runtime);
    expect((await fetch(`${activeConnection.url}/api/vault/setup`, { method: 'POST' })).status).toBe(401);

    expect((await (await agent('/api/vault/new/check', { location: setup.root, name: 'vault' })).json()).check)
      .toEqual({ path: setup.vaultPath, problem: null });
    const changes: Change[] = [];
    runtime.changes.subscribe((batch) => changes.push(...batch.changes));
    const created = await agent('/api/vault/setup', { action: 'create', location: setup.root, name: 'vault' });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({
      vault: { state: 'ready', vaultPath: setup.vaultPath, newVault: { location: setup.root, name: 'XR Collector' } }, documentCount: 0,
    });
    await eventually(() => expect(changes).toContainEqual({ kind: 'vault', scope: 'contents' }));
    expect(runtime.status()).toMatchObject({ state: 'ready', vaultPath: setup.vaultPath });
    expect((await fetch(`${runtime.listeners.ui.url}/api/documents`)).status).toBe(200);
    expect((await fetch(`${runtime.listeners.ui.url}/api/vault/setup`)).status).toBe(200);
    const again = await fetch(`${runtime.listeners.ui.url}/api/vault/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'open', path: setup.vaultPath }),
    });
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe('vault_already_set');
    expect(JSON.parse(await readFile(path.join(setup.value.profilePath, 'vault-selection.json'), 'utf8'))).toEqual({ path: setup.vaultPath });

    await runtime.close();

    const restarted = await startCollectorServer(setup.value);
    cleanups.push(() => restarted.close());
    expect(restarted.status()).toMatchObject({ state: 'ready', vaultPath: setup.vaultPath });
  });

  it('answers vault_invalid or invalid_request for a setup it refuses and leaves the folders untouched', async () => {
    const setup = await selected();
    const runtime = await startCollectorServer(setup.value);
    cleanups.push(() => runtime.close());
    const ui = (body: unknown) => fetch(`${runtime.listeners.ui.url}/api/vault/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const other = path.join(setup.root, 'other');
    await mkdir(other);
    await writeFile(path.join(other, 'notes.txt'), 'keep');
    for (const [body, message] of [
      [{ action: 'open', path: other }, '「other」不是 XR Collector 知識庫。'],
      [{ action: 'create', location: setup.root, name: 'other' }, '這個位置已經有「other」，請換個名稱。'],
    ] as const) {
      const response = await ui(body);
      expect(response.status).toBe(422);
      expect((await response.json()).error).toMatchObject({ code: 'vault_invalid', message: expect.stringContaining(message) });
    }
    for (const body of [{ action: 'create', path: setup.vaultPath }, { action: 'move', path: other }, { action: 'import', location: setup.root, name: 'New' }]) {
      expect((await ui(body)).status, body.action).toBe(400);
    }
    expect(await readdir(other)).toEqual(['notes.txt']);
    await expect(readFile(path.join(setup.value.profilePath, 'vault-selection.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(runtime.status().state).toBe('not_ready');
  });

  it('lets an Agent open another Vault, reopens it after restart and keeps the Agent entry (A-11)', async () => {
    const search: TranscriptSearch = {
      status: () => ({ state: 'ready', indexedDocuments: 0, lastRebuiltAt: null }), index: async () => undefined, remove: async () => undefined,
      rebuild: async () => undefined, search: async () => ({ hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 20 }),
    };
    const base = await options({ capture: vi.fn() }, search);
    const { explicitVaultPath: _explicit, ...value } = base.value;
    const setup = { ...base, value };
    await writeVaultMarker(await mkdir(setup.vaultPath, { recursive: true }).then(() => setup.vaultPath), 'XR Collector test');
    await writeFile(path.join(setup.value.profilePath, 'vault-selection.json'), JSON.stringify({ path: setup.vaultPath }));
    const first = await startCollectorServer(setup.value);
    const agent = await agentClient(first);
    const firstConnection = await connectionOf(first);
    const fixedPort = await portBelowEphemeralRange();
    const configured = await fetch(`${first.listeners.ui.url}/api/device/agent/port`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'fixed', port: fixedPort }),
    });
    expect(configured.status).toBe(200);
    const savedAgentSettings = await readFile(setup.value.agentSettingsFile, 'utf8');
    const target = path.join(setup.value.profilePath, '..', `${path.basename(setup.value.profilePath)}-other`);
    cleanups.push(() => rm(target, { recursive: true, force: true }));
    await writeVaultMarker(await mkdir(target, { recursive: true }).then(() => target), 'XR Collector test');
    const changes: Change[] = [];
    first.changes.subscribe((batch) => changes.push(...batch.changes));
    const opened = await agent('/api/vault/open', { path: target });
    expect(opened.status).toBe(202);
    await eventually(async () => expect(await (await (await agent('/api/vault/status')).json()).state).toBe('completed'));
    await eventually(() => expect(changes.filter((change) => change.kind === 'vault').map((change) => 'scope' in change && change.scope).at(-1)).toBe('contents'));
    expect(changes).toContainEqual({ kind: 'vault', scope: 'transfer' });
    expect((await (await agent('/api/health')).json()).runtime.vaultPath).toBe(path.resolve(target));
    expect((await connectionOf(first)).token).toBe(firstConnection.token);
    expect(await readFile(setup.value.agentSettingsFile, 'utf8')).toBe(savedAgentSettings);
    await first.close();

    const second = await startCollectorServer(setup.value);
    cleanups.push(() => second.close());
    expect(second.status()).toMatchObject({ state: 'ready', vaultPath: path.resolve(target) });
    const again = await agentClient(second);
    expect((await (await again('/api/health')).json()).runtime).toMatchObject({ instanceId: second.instanceId, vaultPath: path.resolve(target) });
    const secondConnection = await connectionOf(second);
    expect(secondConnection).toEqual({ url: `http://127.0.0.1:${fixedPort}`, token: firstConnection.token });
    expect(await readFile(setup.value.agentSettingsFile, 'utf8')).toBe(savedAgentSettings);
    expect(await readdir(setup.vaultPath)).toContain('xr-collector-vault.json');
  });

  it('reports a damaged selection file or Vault as Not Ready', async () => {
    const setup = await selected();
    await writeFile(path.join(setup.value.profilePath, 'vault-selection.json'), '{');
    const damagedSelection = await startCollectorServer(setup.value);
    expect(await vaultSetupOf(damagedSelection)).toMatchObject({ state: 'not_ready', failure: { reason: expect.stringContaining('損壞') } });
    await damagedSelection.close();

    await mkdir(path.join(setup.vaultPath, 'settings'), { recursive: true });
    await writeVaultMarker(setup.vaultPath, 'XR Collector test');
    await writeFile(path.join(setup.vaultPath, 'settings', 'youtube-channels.json'), '{');
    await writeFile(path.join(setup.value.profilePath, 'vault-selection.json'), JSON.stringify({ path: setup.vaultPath }));
    const damagedVault = await startCollectorServer(setup.value);
    cleanups.push(() => damagedVault.close());
    expect(await vaultSetupOf(damagedVault)).toMatchObject({ state: 'not_ready', failure: { path: setup.vaultPath, reason: expect.stringContaining('格式錯誤') } });
    expect(setup.closeSearch).not.toHaveBeenCalled();
  });

  it('creates an explicit empty Vault but never adopts unrecognized content', async () => {
    const setup = await options({ capture: vi.fn() });
    const runtime = await startCollectorServer(setup.value);
    expect(runtime.status()).toMatchObject({ state: 'ready', vaultPath: setup.vaultPath });
    expect(await readdir(setup.vaultPath)).toContain('xr-collector-vault.json');
    await runtime.close();

    const unrecognized = path.join(setup.root, 'unrecognized');
    await mkdir(path.join(unrecognized, 'documents'), { recursive: true });
    const refused = await startCollectorServer({ ...setup.value, explicitVaultPath: unrecognized });
    cleanups.push(() => refused.close());
    expect(refused.status()).toMatchObject({ state: 'not_ready', message: expect.stringContaining('「unrecognized」不是 XR Collector 知識庫。') });
    expect(await readdir(unrecognized)).toEqual(['documents']);
  });

  it('passes vault: null to listeners when started without a workspace, and the complete VaultServices group when started with one', async () => {
    const setup = await options({ capture: vi.fn() });
    const { uiPort: _port, ...runtimeOptions } = setup.value;
    let withoutWorkspaceVault: RuntimeServices['vault'] | undefined;
    const bare = await CollectorRuntime.start({ ...runtimeOptions, workspace: null }, async (services) => {
      withoutWorkspaceVault = services.vault;
      return { close: async () => undefined };
    });
    await bare.close();
    expect(withoutWorkspaceVault).toBeNull();

    let withWorkspaceVault: RuntimeServices['vault'] | undefined;
    const full = await CollectorRuntime.start(runtimeOptions, async (services) => {
      withWorkspaceVault = services.vault;
      return { close: async () => undefined };
    });
    cleanups.push(() => full.close());
    expect(withWorkspaceVault).not.toBeNull();
    expect(Object.keys(withWorkspaceVault ?? {}).sort()).toEqual([
      'activity', 'documents', 'jobs', 'pacing', 'previewItem', 'providedFile', 'providedHtml', 'providedPost', 'schedule', 'search', 'subscriptions', 'transfer',
    ]);
    expect(withWorkspaceVault?.providedFile).not.toBeNull();
    const capturedWeb = await withWorkspaceVault!.providedHtml('web', {
      url: 'https://example.com/runtime-wiring',
      html: `<!doctype html><html><head><title>Runtime Wiring</title></head><body><article><p>${'這是一段驗證 runtime 網頁擷取接線的測試文章正文。'.repeat(10)}</p></article></body></html>`,
    });
    expect(capturedWeb).toMatchObject({ sourceType: 'web', title: 'Runtime Wiring' });
    await full.close();
  });

  it('publishes a scoped ChangeFeed batch for each service mutation under strictly increasing revisions', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-runtime-changes-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const outside = await mkdtemp(path.join(tmpdir(), 'xr-runtime-changes-exports-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const channel = { id: 'UCchangeevents00000000000', title: 'Changes', url: 'https://www.youtube.com/channel/UCchangeevents00000000000' };
    const listed: DiscoveredYouTubeVideo[] = [{
      id: 'chgvideo001', title: 'Video chgvideo001', url: 'https://www.youtube.com/watch?v=chgvideo001', publishedAt: null, upcoming: false,
    }];
    let searchStatusChanged: () => void = () => undefined;
    const search: TranscriptSearch = {
      status: (): SearchStatus => ({ state: 'ready', indexedDocuments: 0, lastRebuiltAt: null }),
      index: async () => undefined,
      remove: async () => undefined,
      search: async (): Promise<SearchResponse> => ({ hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 }),
      rebuild: async () => { searchStatusChanged(); },
    };
    const pacingListeners = new Set<(event: PacingEvent) => void>();
    const pacing: Pacing & { emit: (event: PacingEvent) => void } = {
      group: 'youtube',
      status: () => ({ state: 'idle' as const, level: 0, waitRangeMs: { min: 0, max: 0 } }),
      subscribe: (listener) => { pacingListeners.add(listener); return () => { pacingListeners.delete(listener); }; },
      close: async () => undefined,
      emit: (event) => { for (const listener of pacingListeners) listener(event); },
    };
    const updateListeners = new Set<() => void>();
    const updateBase = {
      currentVersion: '0.1.0', target: 'darwin-arm64', installerAvailable: true,
      lastAttempt: null, lastCheckAttemptAt: null, checkedAt: null, message: '',
    };
    let updateState: DeviceUpdateStatus = { ...updateBase, phase: 'idle' };
    const updates: UpdateAccess = {
      status: () => updateState,
      check: async () => { updateState = { ...updateBase, phase: 'up_to_date' }; for (const listener of updateListeners) listener(); return updateState; },
      download: async () => updateState,
      apply: async () => updateState,
      cancel: async () => updateState,
      subscribe: (listener) => { updateListeners.add(listener); return () => { updateListeners.delete(listener); }; },
    };

    let services!: RuntimeServices;
    const runtime = await CollectorRuntime.start({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      profilePath: root,
      explicitVaultPath: path.join(root, 'vault'),
      workspace: withYouTube({
        capture: {
          capture: async (ref) => ({
            videoId: ref.videoId, sourceUrl: ref.canonicalUrl, title: `Video ${ref.videoId}`, channelId: channel.id,
            channelTitle: channel.title, publishedAt: null, languageCode: 'en', languageName: 'English', subtitleKind: 'manual', bodyMarkdown: 'Body.',
          }),
        },
        channelSource: { resolve: async () => channel, listVideos: async (_ch, page) => listed.slice(page.offset, page.offset + page.limit) },
        pacing: [pacing],
        searchLexicon: 'unused', searchData: path.join(root, 'search'), catalogData: path.join(root, 'catalog'),
        exportFolder: path.join(outside, 'exports'), backupFolder: path.join(outside, 'backups'),
        createSearch: async (_root, statusChanged) => { searchStatusChanged = statusChanged; return { search, ready: async () => undefined, close: async () => undefined }; },
      }),
      updates,
      agentSettingsFile: path.join(root, 'agent-settings.json'),
      skillPath: path.resolve('skills/xr-collector-agent'), ...UNUSED_EXTENSION,
    }, async (ready) => {
      services = ready;
      return { close: async () => undefined };
    });
    cleanups.push(() => runtime.close());

    const batches: ChangeBatch[] = [];
    const unsubscribe = runtime.changes.subscribe((batch) => batches.push(batch));
    cleanups.push(async () => { unsubscribe(); });
    const allChanges = () => batches.flatMap((batch) => batch.changes);
    const waitForChange = (match: (change: Change) => boolean, label: string) => eventually(() => {
      const found = allChanges().find(match);
      if (!found) throw new Error(`no change: ${label}`);
      return found;
    });
    const waitForAnother = async (action: () => unknown, match: (change: Change) => boolean, label: string) => {
      const before = allChanges().filter(match).length;
      await action();
      await eventually(() => expect(allChanges().filter(match).length, label).toBeGreaterThan(before));
    };

    const startRevision = parseCursor(runtime.changes.revision)!.number;
    const vault = services.vault!;

    const submitted = await vault.jobs.submitItem('youtube', 'https://www.youtube.com/watch?v=chgsingle01');
    const itemJob = submitted.job.id;
    await waitForChange((change) => change.kind === 'job' && change.id === itemJob && change.state === 'completed', 'item job completed');
    await waitForChange((change) => change.kind === 'document' && change.id === 'youtube:chgsingle01', 'document saved');
    await waitForChange((change) => change.kind === 'activity', 'activity recorded');

    const youtube = vault.subscriptions.of('youtube')!;
    const added = await youtube.add(channel.url);
    await waitForChange((change) => change.kind === 'subscription' && change.id === channel.id, 'subscription added');
    const checkJob = await eventually(() => {
      const job = vault.jobs.get(added.job.id);
      const followUp = job.result && 'followUpJobId' in job.result ? job.result.followUpJobId : null;
      expect(followUp).toBeTruthy();
      return followUp!;
    });
    await waitForChange((change) => change.kind === 'job' && change.id === checkJob && change.state === 'completed', 'check completed');
    const finished = vault.jobs.get(checkJob);
    const savedSub = (await youtube.list()).find((item) => item.id === channel.id);
    expect(savedSub?.lastCheckedAt).toBe(finished.finishedAt);
    await waitForChange((change) => change.kind === 'document' && change.id === 'youtube:chgvideo001', 'check collected its video');

    const singleDocument = (change: Change) => change.kind === 'document' && change.id === 'youtube:chgsingle01';
    const single = await vault.documents.read('youtube:chgsingle01');
    await waitForAnother(() => vault.documents.setStatus('youtube:chgsingle01', 'draft', single.revision), singleDocument, 'document status changed');
    await waitForAnother(() => vault.documents.delete('youtube:chgsingle01'), singleDocument, 'document deleted');

    await waitForAnother(() => vault.schedule.updateSchedule({ enabled: false }), (change) => change.kind === 'schedule', 'schedule switch saved');
    await waitForAnother(() => vault.search.rebuild(), (change) => change.kind === 'search', 'search rebuilt');

    const connectivity = (change: Change) => change.kind === 'connectivity';
    await waitForAnother(() => runtime.pause.set('offline', true), connectivity, 'went offline');
    await waitForAnother(() => runtime.pause.set('offline', false), connectivity, 'back online');

    const cooldown = (change: Change) => change.kind === 'pacing' && change.group === 'youtube';
    await waitForAnother(() => pacing.emit({ type: 'rate_limited', until: new Date(Date.now() + 60_000).toISOString(), level: 1 }), cooldown, 'cooldown started');
    await waitForAnother(() => pacing.emit({ type: 'cooldown_ended' }), cooldown, 'cooldown ended');

    await waitForAnother(() => updates.check(), (change) => change.kind === 'update', 'update status');
    await waitForAnother(() => services.notifications.update(false), (change) => change.kind === 'notifications', 'notification setting');
    await waitForAnother(() => vault.transfer.exportTo(undefined, false), (change) => change.kind === 'vault' && change.scope === 'transfer', 'vault export');

    const subscriptionChange = (change: Change) => change.kind === 'subscription' && change.id === channel.id;
    await waitForAnother(() => youtube.setEnabled(channel.id, false), subscriptionChange, 'subscription changed');
    await waitForAnother(() => youtube.remove(channel.id), subscriptionChange, 'subscription removed');

    const revisions = batches.map((batch) => parseCursor(batch.revision)!.number);
    expect(revisions).toEqual(revisions.map((_value, index) => revisions[0]! + index));
    expect(revisions[0]).toBe(startRevision + 1);
  });

  it('reads device-level activity event files even when no Vault has been selected yet', async () => {
    const setup = await options({ capture: vi.fn() });
    const { uiPort: _port, explicitVaultPath: _explicit, ...runtimeOptions } = setup.value;
    let services!: RuntimeServices;
    const runtime = await CollectorRuntime.start(runtimeOptions, async (ready) => {
      services = ready;
      return { close: async () => undefined };
    });
    cleanups.push(() => runtime.close());
    expect(runtime.status().state).toBe('not_ready');

    const today = new Date().toISOString();
    await mkdir(path.join(setup.value.profilePath, 'jobs', 'events'), { recursive: true });
    await writeFile(path.join(setup.value.profilePath, 'jobs', 'events', `${today.slice(0, 10)}.jsonl`), `${JSON.stringify({
      eventId: 'old-vault', timestamp: today, severity: 'error', eventType: 'vault.transfer_failed',
      message: '合併失敗', vaultPath: '/vaults/elsewhere', jobId: null,
    })}\n`);

    const page = await services.vault!.activity.query({ limit: 50 });
    expect(page.events.map((event) => event.eventId)).toEqual(['old-vault']);
  });
});
