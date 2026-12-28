// The collector runtime one verification run drives: the checkout's own CollectorRuntime, serving the
// Web UI built for this run, with an isolated profile, Vault and export/backup folders on the slot's ports.
//
// Data modes (XR_VERIFY_DATA):
//   synthetic  YouTube goes through synthetic channels read from <run>/catalog.json in place of yt-dlp;
//              RSS and web pages are the real plugins reading the synthetic feeds and pages this process
//              serves on the feeds port.
//   real       the product's plugins as the development server assembles them: yt-dlp, Deno, live feeds.
//
// Synthetic catalog (<run>/catalog.json, read again on every request so a flow edits it between steps):
//   youtube.channels[]   { id, handle, title, videos: [{ id, title, publishedAt }] }, videos newest first
//   youtube.failListing  channel ID whose listing fails with network_error
//   youtube.failVideo    video ID whose capture fails with video_unavailable
//   youtube.rateLimitNext  true makes the next capture fail with rate_limited, then clears itself; the
//                        YouTube request channel then cools down until youtube.endCooldown
//   youtube.captureDelayMs  how long each capture takes (600 ms by default)
//   feeds["/path"]       { kind: 'rss2' | 'atom' | 'page', title, articles?, feeds?, status? },
//                        { kind: 'article', title, siteName?, publishedAt?, canonical?, feeds?, paragraphs? }
//                        for a web article (four paragraphs about its title when none are given),
//                        { kind: 'nav', title } for a page of links only,
//                        or { status, body, contentType } for a literal answer
//   network              'offline' cuts the device off: synthetic YouTube requests fail with network_error,
//                        and the feeds port, which also answers the runtime's network probe at /connectivity,
//                        drops every connection. 'online' or absent restores it.
//
// Holds stop a request part way until the flow clears the flag again, so a flow makes "in progress"
// and "cooling down" last as long as its steps need:
//   youtube.holdCaptures   a capture waits before its request reaches YouTube (key capture:<videoId>);
//                          the request channel stays free meanwhile, as between two requests
//   youtube.endCooldown    false keeps a cooldown in force (key cooldown); true ends it, and while it
//                          stays true a cooldown ends at once
//   updates.holdPayload    the update payload stops after 62 % of its bytes (key payload)
//   feeds["/path"].hold    the feed answers once the hold is cleared (key feed:/path)
//   holdRetries            a job's retry that comes due waits (key retry)
// <run>/held.json counts what waits now under each key, so a flow waits for a request to be held
// instead of for a time.
// Synthetic titles carry 【合成】 so a screenshot never passes for a real source.
//
// Environment: XR_VERIFY_CHECKOUT, XR_VERIFY_RUN, XR_VERIFY_DATA, XR_VERIFY_VAULT_MODE (selected | fixed | none),
// XR_VERIFY_UI_PORT, XR_VERIFY_AGENT_PORT, XR_VERIFY_FEEDS_PORT.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { simulateLatency } from './lib/simulated-latency.mjs';
import { createSourcePlugins, sourceRegistry } from '../../../../src/app/plugins/index.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { publishedSince } from '../../../../src/shared/documents/published.js';
import { startCollectorServer } from '../../../../src/transport/server/collector-server.js';
import { bundledResources } from '../../../../src/app/runtime/bundled-resources.js';
import { PacingGate } from '../../../../src/domain/pacing/pacing-gate.js';
import { openCollectorLog } from '../../../../src/domain/log/index.js';
import { youtubeSource } from '../../../../src/domain/sources/youtube/adapter.js';
import { youtubePlugin, YOUTUBE_PACING } from '../../../../src/domain/sources/youtube/server.js';
import { createRssPlugin, RSS_PACING } from '../../../../src/domain/sources/rss/server.js';
import { createFilePlugin } from '../../../../src/domain/sources/file/server.js';
import { createNotePlugin } from '../../../../src/domain/sources/note/server.js';
import { createWebPlugin, WEB_PACING } from '../../../../src/domain/sources/web/server.js';
import { createVaultDirectory } from '../../../../src/domain/vault/vault-directory.js';
import { VaultSelection } from '../../../../src/domain/vault/vault-selection.js';
import { exportFolder, backupFolder } from '../../../../src/domain/vault/exchange/transfer-files.js';
import { rss2, atom, page, webArticle, navigationPage, paragraphsAbout } from '../../../../tests/support/synthetic-feeds.js';
import { UpdateService } from '../../../../src/domain/updates/update-service.js';
import { backgroundTimers, systemTimers } from '../../../../src/shared/lib/time.js';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { VaultServiceOptions } from '../../../../src/app/runtime/vault-workspace.js';
import type { CollectorServerOptions } from '../../../../src/transport/server/collector-server.js';
import type { GatePriority, PacingGateOptions } from '../../../../src/domain/pacing/pacing-gate.js';
import type { ConnectivityOptions } from '../../../../src/domain/jobs/connectivity.js';
import type { PluginRuntime } from '../../../../src/shared/sources/source-contract.js';
import type { SyntheticArticle } from '../../../../tests/support/synthetic-feeds.js';

const checkout = path.resolve(process.env.XR_VERIFY_CHECKOUT!);
const run = path.resolve(process.env.XR_VERIFY_RUN!);
const data = process.env.XR_VERIFY_DATA ?? 'synthetic';
const vaultMode = process.env.XR_VERIFY_VAULT_MODE ?? 'selected';
const port = (name: string) => Number(process.env[`XR_VERIFY_${name}_PORT`]);

const profilePath = path.join(run, 'profile');
const log = openCollectorLog({ folder: path.join(profilePath, 'logs') });
const vaultPath = path.join(run, 'vault');
const catalogPath = path.join(run, 'catalog.json');
const loginStartupFixturePath = path.join(run, 'login-startup-fixture.json');
const scheduleTriggerPath = path.join(run, 'schedule-trigger');
const shutdownRequestPath = path.join(run, 'shutdown-request');
const heldPath = path.join(run, 'held.json');
const catalog = () => JSON.parse(readFileSync(catalogPath, 'utf8'));
/** Writes through a temporary file and a rename, so a flow reading the file never sees part of it. */
const writeAtomic = (file: string, value: unknown) => {
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2));
  renameSync(temporary, file);
};

// What waits on a hold now, by key (see the top of this file).
const held = new Map<string, number>();
const countHeld = (key: string, change: number) => {
  const count = (held.get(key) ?? 0) + change;
  if (count > 0) held.set(key, count); else held.delete(key);
  writeAtomic(heldPath, Object.fromEntries(held));
};
writeAtomic(heldPath, {});
/**
 * Resolves once `holding()` turns false, or at once when it already is; `gone()` ends the wait for a
 * request whose connection closed meanwhile. The polling timer does not keep the process alive, so
 * a held request never delays the server's shutdown.
 */
async function hold(key: string, holding: () => boolean, gone: () => boolean = () => false): Promise<void> {
  if (!holding()) return;
  countHeld(key, 1);
  try {
    await new Promise<void>((resolve) => {
      const stop = backgroundTimers.every(50, () => {
        if (holding() && !gone()) return;
        stop();
        resolve();
      });
    });
  } finally {
    countHeld(key, -1);
  }
}
const offline = () => catalog().network === 'offline';
const cutOff = () => { if (offline()) throw new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。（合成斷網）'); };
/** Longer than any flow runs; the flow ends the cooldown. */
const HELD_COOLDOWN_MS = 60 * 60_000;
const createdBy = `XR Collector (verify skill, ${data} data)`;
// The checkout's runtime programs and lexicon, found as the development App finds them.
const resources = bundledResources({ packaged: false, checkout });
const program = resources.program;

// Opt-in fixture for the recorded update flow. The feeds port serves an electron-builder style
// latest-mac.yml and its payload, and the real UpdateService drives a fixture updater that reads
// them the way electron-updater does: a missing feed reads as ERR_UPDATER_CHANNEL_FILE_NOT_FOUND and
// a payload whose sha512 differs from the feed fails the download. Installing only records the
// request; the next start reads the running version from updates.currentVersion. Other
// verification runs do not receive an update service.
//   updates.version         the version the feed offers (0.1.1 by default)
//   updates.currentVersion  the version this server runs as (0.1.0 by default), read at start
//   updates.feedStatus      the HTTP status of latest-mac.yml (200 by default)
//   updates.payloadMode     'corrupt' serves a payload whose sha512 differs from the feed
const updateEnabled = () => data === 'synthetic' && catalog().updates?.enabled === true;
const sha512 = (value: Buffer) => createHash('sha512').update(value).digest('base64');
const currentVersion = updateEnabled() ? String(catalog().updates?.currentVersion ?? '0.1.0') : '0.1.0';
const fixtureBuildInfo = Object.freeze({ schemaVersion: 1, kind: 'development', version: currentVersion, builtAt: '2026-10-27T00:00:00.000Z',
  commit: '1'.repeat(40), buildId: `verify-update-${currentVersion}`, target: 'darwin-arm64', sourceDirty: false });
const updateFixture = (version = String(catalog().updates?.version ?? '0.1.1')) => {
  const prefix = Buffer.from(`XR-COLLECTOR-VERIFY-UPDATE-${version}\n`);
  const payload = Buffer.concat([prefix, Buffer.alloc(100_000 - prefix.byteLength, version.endsWith('.2') ? 0x37 : 0x36)]);
  const payloadName = `XR-Collector-${version}-mac-arm64.zip`;
  const feedBody = Buffer.from(stringifyYaml({ version, files: [{ url: payloadName, sha512: sha512(payload), size: payload.byteLength }],
    path: payloadName, sha512: sha512(payload), releaseDate: '2026-10-27T00:00:00.000Z' }));
  return { version, payload, payloadName, feedBody };
};
const newer = (left: string, right: string) => {
  const [a, b] = [left, right].map((value) => value.split('.').map(Number));
  for (let index = 0; index < 3; index += 1) if (a![index] !== b![index]) return a![index]! > b![index]!;
  return false;
};
const fixtureUpdater = (feedBase: string) => ({
  available: true,
  check: async () => {
    const response = await fetch(`${feedBase}latest-mac.yml`);
    if (response.status === 404) {
      throw Object.assign(new Error('Cannot find channel "latest-mac.yml" update info: HttpError: 404'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' });
    }
    if (!response.ok) throw new Error(`HttpError: ${response.status}`);
    const feed = parseYaml(await response.text());
    return newer(feed.version, currentVersion) ? { version: feed.version } : null;
  },
  download: async (progress: (transferred: number, total: number) => void, signal: AbortSignal) => {
    const feed = parseYaml(await (await fetch(`${feedBase}latest-mac.yml`, { signal })).text());
    const file = feed.files[0];
    const response = await fetch(`${feedBase}${file.url}`, { signal });
    if (!response.ok || !response.body) throw new Error(`HttpError: ${response.status}`);
    const parts: Buffer[] = [];
    let transferred = 0;
    for await (const part of response.body) {
      parts.push(Buffer.from(part));
      transferred += part.byteLength;
      progress(transferred, file.size);
    }
    const actual = sha512(Buffer.concat(parts));
    if (actual !== file.sha512) throw new Error(`sha512 checksum mismatch, expected ${file.sha512}, got ${actual}`);
  },
});

type LoginStartupFixture = {
  mode: 'unavailable' | 'normal' | 'failure' | 'requires_approval';
  enabled: boolean;
};
if (!existsSync(loginStartupFixturePath)) writeFileSync(loginStartupFixturePath, JSON.stringify({ mode: 'unavailable', enabled: false }, null, 2));
const readLoginStartup = (): LoginStartupFixture => JSON.parse(readFileSync(loginStartupFixturePath, 'utf8'));
const loginStartupStatus = (fixture = readLoginStartup()) => {
  if (fixture.mode === 'unavailable') return {
    supported: false, enabled: false, state: 'unavailable' as const,
    message: '登入自啟只可在已安裝的 macOS 或 Windows App 中設定。',
  };
  if (fixture.mode === 'requires_approval') return {
    supported: true, enabled: false, state: 'requires_approval' as const,
    message: '請到「系統設定 → 一般 → 登入項目與延伸功能」允許 XR Collector。',
  };
  return {
    supported: true, enabled: fixture.enabled, state: fixture.enabled ? 'enabled' as const : 'disabled' as const,
    message: fixture.enabled ? '已在登入電腦時自動啟動。' : '登入自啟已關閉。',
  };
};
// Verification-only platform fixture. The product receives only the normal LoginStartupAccess seam;
// flows mutate this run-local file to model OS read-back, never through a product API.
const loginStartup = {
  status: async () => loginStartupStatus(),
  update: async (enabled: boolean) => {
    const fixture = readLoginStartup();
    if (fixture.mode === 'unavailable') throw new CollectorError('login_startup_unavailable', loginStartupStatus().message);
    if (fixture.mode === 'requires_approval') throw new CollectorError('login_startup_requires_approval', loginStartupStatus().message);
    if (fixture.mode === 'failure') throw new CollectorError('login_startup_failed', '合成作業系統拒絕更新登入自啟。');
    writeAtomic(loginStartupFixturePath, { mode: 'normal', enabled });
    return loginStartupStatus();
  },
};

function syntheticFeedServer() {
  const server = createServer((request, response) => {
    if (offline()) { request.socket.destroy(); return; }
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/connectivity') { response.writeHead(204).end(); return; }
    const fixture = updateEnabled() ? updateFixture() : null;
    if (fixture && pathname === '/updates/latest-mac.yml') {
      const status = Number(catalog().updates.feedStatus ?? 200);
      response.writeHead(status, { 'content-type': 'text/yaml', 'content-length': status === 200 ? fixture.feedBody.byteLength : 0 }).end(status === 200 ? fixture.feedBody : undefined); return;
    }
    if (fixture && pathname === `/updates/${fixture.payloadName}`) {
      const settings = catalog().updates;
      const body = settings.payloadMode === 'corrupt' ? Buffer.from(fixture.payload) : fixture.payload;
      if (settings.payloadMode === 'corrupt') body.writeUInt8(body.readUInt8(body.length - 1) ^ 0xff, body.length - 1);
      response.writeHead(200, { 'content-type': 'application/zip', 'content-length': body.byteLength });
      const holding = () => catalog().updates?.holdPayload === true;
      if (!holding()) { response.end(body); return; }
      const first = Math.floor(body.byteLength * 0.62);
      response.write(body.subarray(0, first));
      void hold('payload', holding, () => response.destroyed).then(() => { if (!response.destroyed) response.end(body.subarray(first)); });
      return;
    }
    const answer = () => {
      // The route is read when the feed answers, so what a flow sets during a hold is what the held request gets.
      const route = catalog().feeds?.[pathname];
      if (!route) { response.writeHead(404).end('not found'); return; }
      const body = route.kind === 'rss2' ? rss2(route.title, revive(route.articles))
        : route.kind === 'atom' ? atom(route.title, revive(route.articles), route.base)
          : route.kind === 'page' ? page(route.title, route.feeds ?? [])
            : route.kind === 'article' ? webArticle({
              ...route, publishedAt: route.publishedAt ? new Date(route.publishedAt) : undefined,
              paragraphs: route.paragraphs ?? paragraphsAbout(route.title, 4),
            })
              : route.kind === 'nav' ? navigationPage(route.title)
                : route.body;
      const html = route.kind === 'page' || route.kind === 'article' || route.kind === 'nav';
      const type = route.contentType ?? (html ? 'text/html; charset=utf-8' : 'application/rss+xml; charset=utf-8');
      response.writeHead(route.status ?? 200, { 'content-type': type }).end(body);
    };
    void hold(`feed:${pathname}`, () => catalog().feeds?.[pathname]?.hold === true, () => response.destroyed)
      .then(() => { if (!response.destroyed) answer(); });
  });
  // Feed builders take Date values; the catalog stores ISO strings.
  const revive = (articles: Array<Omit<SyntheticArticle, 'publishedAt'> & { publishedAt?: string | null }> = []): SyntheticArticle[] =>
    articles.map((article) => ({ ...article, publishedAt: article.publishedAt ? new Date(article.publishedAt) : null }));
  return new Promise<typeof server>((resolve) => server.listen(port('FEEDS'), '127.0.0.1', () => resolve(server)));
}

async function syntheticSources() {
  const fast = { log, statePath: null, waitRangeMs: { min: 100, max: 250 } } satisfies PacingGateOptions;
  // A YouTube cooldown lasts until the flow ends it (youtube.endCooldown). Its timer is the gate's
  // only one longer than a minute; the gap between two requests stays a plain timer.
  const youtubeGate = await PacingGate.open(YOUTUBE_PACING, {
    ...fast,
    cooldown: { initialMs: HELD_COOLDOWN_MS, maxMs: HELD_COOLDOWN_MS },
    timers: {
      after: (ms: number, callback: () => void) => {
        if (ms <= 60_000) return backgroundTimers.after(ms, callback);
        let cancelled = false;
        void hold('cooldown', () => !cancelled && catalog().youtube?.endCooldown !== true).then(() => { if (!cancelled) callback(); });
        return () => { cancelled = true; };
      },
      every: backgroundTimers.every,
    },
  });
  const rssGate = await PacingGate.open(RSS_PACING, fast);
  const webGate = await PacingGate.open(WEB_PACING, fast);
  const gates = new Map([[youtubeGate.group, youtubeGate], [webGate.group, webGate], [rssGate.group, rssGate]]);
  const youtube = () => catalog().youtube ?? { channels: [] };

  const channels = {
    resolve: (inputUrl: string, options: { priority?: GatePriority; signal?: AbortSignal } = {}) =>
      youtubeGate.run(options.priority ?? 'interactive', async () => {
        await simulateLatency(400);
        cutOff();
        const url = new URL(inputUrl.startsWith('@') ? `https://www.youtube.com/${inputUrl}` : inputUrl);
        const parts = url.pathname.split('/').filter(Boolean);
        const found = youtube().channels.find((channel: { id: string; handle: string }) =>
          parts[0] === `@${channel.handle}` || (parts[0] === 'channel' && parts[1] === channel.id));
        if (!found) throw new CollectorError('invalid_subscription', '無法辨認這個 YouTube 頻道。');
        return { id: found.id, title: found.title, url: `https://www.youtube.com/channel/${found.id}/videos` };
      }, options.signal),
    listVideos: (channel: { id: string }, listing: { offset: number; limit: number }, options: { priority?: GatePriority; signal?: AbortSignal } = {}) =>
      youtubeGate.run(options.priority ?? 'background', async () => {
        await simulateLatency(200);
        cutOff();
        const current = youtube();
        if (current.failListing === channel.id) throw new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。（合成錯誤）');
        const videos = current.channels.find((candidate: { id: string }) => candidate.id === channel.id)?.videos ?? [];
        return videos.slice(listing.offset, listing.offset + listing.limit).map((video: { id: string; title: string; publishedAt: string }) => ({
          id: video.id, title: video.title, url: `https://www.youtube.com/watch?v=${video.id}`, publishedAt: video.publishedAt, upcoming: false,
        }));
      }, options.signal),
  };
  const capture = {
    capture: async (video: { videoId: string; canonicalUrl: string }, options: { publishedNotBefore?: string; signal?: AbortSignal } = {}) => {
      // Like a running yt-dlp, a held capture ignores the signal, which only takes back a request
      // still waiting for its turn in the gate.
      await hold(`capture:${video.videoId}`, () => catalog().youtube?.holdCaptures === true);
      return youtubeGate.run('background', async () => {
        cutOff();
        const current = catalog();
        if (current.youtube?.rateLimitNext) {
          writeAtomic(catalogPath, { ...current, youtube: { ...current.youtube, rateLimitNext: false } });
          throw new CollectorError('rate_limited', 'YouTube 暫時限制連線。（合成冷卻）');
        }
        const owner = youtube().channels.find((channel: { videos: Array<{ id: string }> }) => channel.videos.some((candidate) => candidate.id === video.videoId));
        const found = owner?.videos.find((candidate: { id: string }) => candidate.id === video.videoId);
        if (!owner || !found || current.youtube?.failVideo === video.videoId) throw new CollectorError('video_unavailable', '這支影片無法收集。（合成錯誤）');
        if (options.publishedNotBefore && !publishedSince(found.publishedAt, options.publishedNotBefore)) {
          throw new CollectorError('out_of_range', '這支影片的發布時間早於收集範圍。');
        }
        await simulateLatency(Number(current.youtube?.captureDelayMs ?? 600));
        // The network can drop while a capture is under way.
        cutOff();
        return {
          videoId: video.videoId, sourceUrl: video.canonicalUrl, title: found.title, channelId: owner.id, channelTitle: owner.title,
          publishedAt: found.publishedAt, languageCode: 'zh-Hant', languageName: '中文（合成）', subtitleKind: 'manual' as const,
          bodyMarkdown: found.body ?? `【合成字幕】${found.title}。這是驗證用的合成內容，不是真實影片。\n\n## 第二段\n\n合成段落，用來檢查閱讀頁排版。`,
        };
      }, options.signal);
    },
  };
  const runtime = { profilePath, env: process.env, program, gate: (group: string) => gates.get(group)! } satisfies PluginRuntime;
  const plugins = [youtubePlugin(youtubeSource(capture, channels)), createNotePlugin(), createFilePlugin(runtime), createWebPlugin(runtime), createRssPlugin(runtime)];
  return { registry: sourceRegistry(plugins), plugins, pacing: [...gates.values()] };
}

const feeds = data === 'synthetic' ? await syntheticFeedServer() : null;
const sources = data === 'synthetic'
  ? await syntheticSources()
  : await createSourcePlugins({ profilePath, env: process.env, program, log });
const updateService = updateEnabled() ? await UpdateService.open({
  updater: fixtureUpdater(`http://127.0.0.1:${port('FEEDS')}/updates/`),
  currentVersion,
  target: fixtureBuildInfo.target,
  directory: path.join(profilePath, 'updates'),
  // A Web run cannot hand over to a native installer; the install stays requested until the flow restarts the server.
  restartToInstall: () => undefined,
}) : null;

// `selected` opens the Vault the way a user's chosen one opens, so opening another stays available;
// `fixed` is the XR_COLLECTOR_VAULT path, where the location cannot change. The Vault is created on the
// run's first start only; a restart finds the profile's vault-selection.json and opens whatever Vault
// it names, as the app does after the user switched it.
const selectionFile = path.join(profilePath, 'vault-selection.json');
mkdirSync(path.join(run, 'documents'), { recursive: true });
if (vaultMode === 'selected' && !existsSync(selectionFile)) {
  await createVaultDirectory(vaultPath, createdBy, sources.registry);
  await new VaultSelection(profilePath).write(vaultPath);
}
// Synthetic data confirms the network against the feeds port, so `network: 'offline'` in the catalog
// reads as a lost network; an offline device is confirmed again every 2 s instead of 30 s.
const syntheticConnectivity = {
  probe: (signal: AbortSignal) => fetch(`http://127.0.0.1:${port('FEEDS')}/connectivity`, { signal, cache: 'no-store' })
    .then((response) => response.status === 204, () => false),
  offlineRecheckMs: 2_000,
} satisfies Omit<ConnectivityOptions, 'pause'>;
/** The polls of the schedulers running now: the open Vault's, replaced when it reloads or switches. */
const schedulerPolls = new Set<() => Promise<void>>();
const runtime = await startCollectorServer({
  profilePath,
  log,
  sources: sources.registry,
  ...(updateService ? { buildInfo: fixtureBuildInfo, updates: updateService } satisfies Partial<CollectorServerOptions> : {}),
  ...(data === 'synthetic' ? { connectivity: syntheticConnectivity } satisfies Partial<CollectorServerOptions> : {}),
  workspace: {
    plugins: sources.plugins,
    pacing: sources.pacing,
    searchLexicon: resources.searchLexicon,
    searchData: path.join(profilePath, 'search'), catalogData: path.join(profilePath, 'catalog'),
    // The product's folder names under the run, as the app puts them under ~/Documents.
    exportFolder: exportFolder(path.join(run, 'documents')),
    backupFolder: backupFolder(path.join(run, 'documents')),
    // Keep retry state transitions but make synthetic failures settle promptly. Production uses the
    // normal 30 s / 120 s delays; this option already exists for controlled runtimes and tests. A
    // retry that comes due waits while the catalog's holdRetries is true.
    ...(data === 'synthetic' ? {
      jobRetry: { maxAttempts: 3, delaysMs: [2_000, 3_000] },
      // Each started scheduler polls on its interval and also when a flow writes schedule-trigger.
      scheduleTimer: (poll: () => Promise<void>, ms: number) => {
        const stopPolling = systemTimers.every(ms, () => { void poll(); });
        schedulerPolls.add(poll);
        return () => { stopPolling(); schedulerPolls.delete(poll); };
      },
      jobTimers: {
        after: (ms: number, callback: () => void) => {
          let cancelled = false;
          const cancel = systemTimers.after(ms, () => {
            void hold('retry', () => !cancelled && catalog().holdRetries === true).then(() => { if (!cancelled) callback(); });
          });
          return () => { cancelled = true; cancel(); };
        },
        every: systemTimers.every,
      },
    } satisfies Partial<VaultServiceOptions> : {}),
  },
  ...(vaultMode === 'fixed' ? { explicitVaultPath: vaultPath } satisfies Partial<CollectorServerOptions> : {}),
  // A new Vault goes in the run's Documents folder unless another place is picked, so accepting the default stays isolated.
  newVaultLocation: path.join(run, 'documents'),
  createdBy,
  agentSettingsFile: path.join(profilePath, 'agent-settings.json'),
  skillPath: resources.skill,
  agentPort: port('AGENT'),
  extensionPackage: path.join(run, 'extension'),
  uiPort: port('UI'),
  webRoot: path.join(run, 'web'),
  loginStartup,
});
// A flow can move nextCheckAt into the past and touch this run-local file to request one scheduler
// poll immediately. This keeps scheduled-trigger semantics while avoiding a 15-second wall-clock
// wait per fixture. It belongs to the verify server, so product runtimes keep their normal timer.
let scheduleTrigger = '';
const stopScheduleTrigger = data === 'synthetic' ? systemTimers.every(50, () => {
  if (!existsSync(scheduleTriggerPath)) return;
  const value = readFileSync(scheduleTriggerPath, 'utf8');
  if (value === scheduleTrigger) return;
  scheduleTrigger = value;
  // `schedule-trigger.done` names the last trigger whose poll has finished, so a flow waits for
  // the poll itself instead of a fixed time. With no scheduler running nothing polls, so nothing
  // is written and the waiting flow fails.
  const polls = [...schedulerPolls];
  if (polls.length === 0) {
    console.error('verify schedule trigger found no running scheduler');
    return;
  }
  void Promise.all(polls.map((poll) => poll())).then(() => writeFileSync(`${scheduleTriggerPath}.done`, value));
}) : null;
console.log(`verify server ready at ${runtime.listeners.ui.url} (${data} data, Vault ${vaultMode})`);
logFailedRequests(runtime.listeners.ui.app.server);

// The product's HTTP app runs without a logger, so server.log records each answer with status 400
// or above: method, path, status and the code and message of its { error } body. Watching the
// underlying Node server leaves the app itself untouched.
function logFailedRequests(server: import('node:http').Server): void {
  server.prependListener('request', (request, response) => {
    const chunks: Buffer[] = [];
    const end = response.end.bind(response) as (...args: unknown[]) => typeof response;
    response.end = ((...args: unknown[]) => {
      if (response.statusCode >= 400 && (typeof args[0] === 'string' || Buffer.isBuffer(args[0]))) chunks.push(Buffer.from(args[0]));
      return end(...args);
    }) as typeof response.end;
    response.on('finish', () => {
      if (response.statusCode < 400) return;
      let error: { code?: string; message?: string } | undefined;
      try { error = JSON.parse(Buffer.concat(chunks).toString('utf8')).error; } catch { /* not JSON */ }
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      console.error(`[${new Date().toISOString()}] ${request.method} ${pathname} → ${response.statusCode} ${error?.code ?? '-'}${error?.message ? ` ${error.message}` : ''}`);
    });
  });
}

const stopShutdownWatch = backgroundTimers.every(50, () => {
  if (!existsSync(shutdownRequestPath)) return;
  stopShutdownWatch();
  rmSync(shutdownRequestPath, { force: true });
  void stop();
});

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  stopShutdownWatch();
  stopScheduleTrigger?.();
  try {
    await updateService?.close();
    await runtime.close();
    feeds?.closeAllConnections();
    feeds?.close();
    process.exitCode = 0;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
