// Broken, the Agent or Extension key leaves XR Collector somewhere other than the connection data: in another answer,
// a change event, the program log, the activity log or another file the runtime writes, or an error answer echoes a
// key the request carried in a value.
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { startCollectorServer } from '../../../src/transport/server/collector-server.js';
import { openCollectorLog } from '../../../src/domain/log/index.js';
import { withYouTube } from '../../support/youtube-sources.js';
import { eventually } from '../../support/wait.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { QUIET_OUTPUT } from '../../support/log.js';
import { UNUSED_EXTENSION } from '../../support/extension.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const channel = { id: 'UC-secrets', title: 'Secrets', url: 'https://www.youtube.com/channel/UC-secrets' };

interface Answer { route: string; status: number; text: string }
interface Connection { url: string; token: string }

async function writtenFiles(root: string, except: readonly string[]): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (!except.includes(file)) files.set(path.relative(root, file), await readFile(file, 'utf8'));
  }
  return files;
}

describe('the Agent and Extension keys', () => {
  it('leave only in the connection data, through collection failures, error answers and key resets', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-secrets-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const profilePath = path.join(root, 'profile');
    await mkdir(profilePath);
    const agentSettingsFile = path.join(root, 'agent-settings.json');
    const log = openCollectorLog({ folder: path.join(profilePath, 'logs'), output: QUIET_OUTPUT });
    const runtime = await startCollectorServer({
      log,
      sources: PRODUCT_SOURCES,
      profilePath,
      explicitVaultPath: path.join(root, 'vault'),
      workspace: withYouTube({
        capture: { capture: async () => { throw new CollectorError('video_unavailable', '這支影片目前無法存取。', { detail: 'ERROR: unavailable' }); } },
        channelSource: {
          resolve: async (url) => {
            if (url.includes('@broken')) throw new CollectorError('invalid_subscription', '無法讀取這個 YouTube 頻道。');
            return channel;
          },
          listVideos: async () => { throw new CollectorError('capture_failed', '無法列出影片。'); },
        },
        searchLexicon: path.join(root, 'missing-lexicon.txt'), searchData: path.join(root, 'search'), catalogData: path.join(root, 'catalog'), exportFolder: path.join(root, 'exports'), backupFolder: path.join(root, 'backups'),
      }),
      agentSettingsFile,
      skillPath: path.resolve('skills/xr-collector-agent'), ...UNUSED_EXTENSION,
      uiPort: 0,
    });
    cleanups.push(() => runtime.close());
    const ui = runtime.listeners.ui.url;
    const answers: Answer[] = [];
    const connectionData: Answer[] = [];
    const call = async (base: string, route: string, init: RequestInit & { key?: string } = {}): Promise<Answer> => {
      const { key, ...rest } = init;
      const response = await fetch(`${base}${route}`, {
        ...rest, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(rest.body ? { 'content-type': 'application/json' } : {}) },
      });
      const answer = { route: `${rest.method ?? 'GET'} ${route}`, status: response.status, text: await response.text() };
      answers.push(answer);
      return answer;
    };
    const handsOut = async (route: string, method = 'GET'): Promise<Connection> => {
      const answer = await call(ui, route, { method });
      answers.pop();
      connectionData.push(answer);
      return (JSON.parse(answer.text) as { connection: Connection }).connection;
    };
    const json = <T>(answer: Answer): T => JSON.parse(answer.text) as T;

    const agentConnection = await handsOut('/api/device/agent/connection');
    const extensionConnection = await handsOut('/api/device/extension/connection');
    const agent = agentConnection.url;
    let agentKey = agentConnection.token;
    const origin = json<{ revision: string }>(await call(agent, '/api/changes', { key: agentKey })).revision;

    const itemJob = json<{ job: { id: string } }>(await call(agent, '/api/items', {
      method: 'POST', key: agentKey, body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=iiiiiiiiiii' }),
    })).job.id;
    await eventually(async () => expect(json<{ job: { state: string } }>(await call(agent, `/api/jobs/${itemJob}`, { key: agentKey })).job.state).toBe('failed'));
    expect((await call(agent, '/api/subscriptions', { method: 'POST', key: agentKey, body: JSON.stringify({ url: channel.url }) })).status).toBe(202);
    await eventually(async () => {
      const { subscription } = json<{ subscription: { checkFailures: unknown } }>(await call(agent, `/api/subscriptions/youtube/${channel.id}`, { key: agentKey }));
      expect(subscription.checkFailures).toMatchObject({ count: 1, error: { code: 'capture_failed' } });
    });

    const errorAnswers = [
      await call(ui, '/api/subscription-previews', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/@broken' }) }),
      await call(agent, '/api/subscription-previews', { method: 'POST', key: agentKey, body: JSON.stringify({ url: 'https://www.youtube.com/@broken' }) }),
      await call(agent, '/api/jobs', { key: extensionConnection.token }),
      await call(agent, '/api/jobs', { key: `${agentKey}-wrong` }),
      await call(ui, `/api/activity?jobId=${agentKey}&unknown=1`),
      await call(ui, `/api/activity?since=${agentKey}`),
      await call(agent, `/api/jobs/${agentKey}`, { key: agentKey }),
      await call(ui, '/api/subscription-previews', { method: 'POST', body: JSON.stringify({ url: `https://www.youtube.com/@broken?key=${agentKey}` }) }),
      await call(ui, `/api/no-such-route?key=${agentKey}`),
    ];
    expect(errorAnswers.map(({ status }) => status)).toEqual([400, 400, 401, 401, 400, 400, 404, 400, 404]);

    agentKey = (await handsOut('/api/device/agent/key/reset', 'POST')).token;
    const resetExtension = await handsOut('/api/device/extension/key/reset', 'POST');
    connectionData.push(await call(ui, '/api/device/agent/skill'));
    answers.pop();
    await call(agent, `/api/changes?after=${origin}`, { key: agentKey });
    await call(agent, '/api/activity?limit=100', { key: agentKey });
    await call(agent, '/api/device/logs', { key: agentKey });
    await call(ui, '/api/device/agent');
    await call(ui, '/api/device/extension');
    await call(ui, '/api/jobs');

    const keys = [agentConnection.token, agentKey, extensionConnection.token, resetExtension.token];
    expect(new Set(keys).size).toBe(4);
    for (const key of keys) expect(connectionData.some(({ text }) => text.includes(key)), 'the connection data hands out every key').toBe(true);
    for (const { route, text } of answers) {
      for (const key of keys) expect.soft(text.includes(key), `${route} answers a key`).toBe(false);
    }

    await runtime.close();
    await log.flushed();
    const files = await writtenFiles(root, [agentSettingsFile, path.join(profilePath, 'extension-settings.json')]);
    expect([...files.keys()]).toEqual(expect.arrayContaining([path.join('profile', 'logs', 'collector.jsonl')]));
    expect([...files.keys()].some((file) => file.startsWith(path.join('profile', 'jobs', 'events')))).toBe(true);
    for (const [file, text] of files) {
      for (const key of keys) expect.soft(text.includes(key), `${file} holds a key`).toBe(false);
    }
  });
});
