// Broken, Onboarding races leave a leaked open workspace, write a selection for an aborted setup,
// allow two concurrent setups to collide, or strand the runtime in the wrong state.
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollectorRuntime, type RuntimeServices } from '../../../src/app/runtime/collector-runtime.js';
import { UnavailableTranscriptSearch } from '../../../src/domain/search/managed-transcript-search.js';
import { writeVaultMarker } from '../../../src/domain/vault/vault-directory.js';
import { UNUSED_EXTENSION } from '../../support/extension.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { flushMicrotasks } from '../../support/wait.js';
import { withYouTube } from '../../support/youtube-sources.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function exists(target: string): Promise<boolean> {
  return access(target).then(() => true, () => false);
}

interface StartedHarness {
  root: string;
  profilePath: string;
  runtime: CollectorRuntime;
  services: RuntimeServices;
  log: ReturnType<typeof recordingLog>;
  createSearchCalls: () => number;
  closeSearch: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

async function startUnsetRuntime(options: {
  onCreateSearch?: (root: string) => Promise<void>;
} = {}): Promise<StartedHarness> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-onboarding-race-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const profilePath = path.join(root, 'profile');
  await mkdir(profilePath);

  let createCalls = 0;
  const log = recordingLog();
  const closeSearch = vi.fn<() => Promise<void>>(async () => undefined);
  let capturedServices: RuntimeServices | null = null;
  const runtime = await CollectorRuntime.start({
    profilePath,
    log,
    sources: PRODUCT_SOURCES,
    workspace: withYouTube({
      capture: { capture: vi.fn() },
      channelSource: { resolve: vi.fn(), listVideos: async () => [] },
      searchLexicon: 'unused',
      searchData: path.join(root, 'search'),
      catalogData: path.join(root, 'catalog'),
      exportFolder: path.join(root, 'exports'),
      backupFolder: path.join(root, 'backups'),
      createSearch: async (vaultRoot) => {
        createCalls += 1;
        if (options.onCreateSearch) await options.onCreateSearch(vaultRoot);
        return { search: new UnavailableTranscriptSearch('test'), ready: async () => undefined, close: closeSearch };
      },
    }),
    agentSettingsFile: path.join(root, 'agent-settings.json'),
    skillPath: path.resolve('skills/xr-collector-agent'),
    ...UNUSED_EXTENSION,
  }, async (services) => {
    capturedServices = services;
    return { close: async () => undefined };
  });
  cleanups.push(() => runtime.close());
  if (!capturedServices) throw new Error('RuntimeServices were not provided to listen');
  return {
    root,
    profilePath,
    runtime,
    services: capturedServices,
    log,
    createSearchCalls: () => createCalls,
    closeSearch,
  };
}

describe('CollectorRuntime Onboarding state transitions and concurrency', () => {
  it('recovers from a failed setup on retry and rejects setup with vault_busy after close()', async () => {
    let failFirstSearch = true;
    const harness = await startUnsetRuntime({
      onCreateSearch: async () => {
        if (failFirstSearch) {
          failFirstSearch = false;
          throw new Error('search startup boom');
        }
      },
    });

    await expect(
      harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'first-try' }),
    ).rejects.toMatchObject({ code: 'vault_invalid' });
    expect(harness.runtime.status()).toMatchObject({ state: 'not_ready', vaultPath: null });

    const created = await harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'recovered' });
    const recoveredPath = path.join(harness.root, 'recovered');
    expect(created).toMatchObject({ vault: { state: 'ready', vaultPath: recoveredPath }, documentCount: 0 });
    expect(harness.runtime.status()).toMatchObject({ state: 'ready', vaultPath: recoveredPath });

    await harness.runtime.close();
    expect(harness.runtime.status()).toMatchObject({ state: 'stopped' });
    expect(harness.closeSearch).toHaveBeenCalledTimes(1);

    await expect(
      harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'after-close' }),
    ).rejects.toMatchObject({ code: 'vault_busy' });
  });

  it('rejects a second concurrent setup with vault_busy while the first setup is opening the workspace', async () => {
    const entered = deferred();
    const release = deferred();
    const harness = await startUnsetRuntime({
      onCreateSearch: async () => {
        entered.resolve();
        await release.promise;
      },
    });

    const first = harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'primary' });
    await entered.promise;

    await expect(
      harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'contender' }),
    ).rejects.toMatchObject({ code: 'vault_busy' });
    expect(await exists(path.join(harness.root, 'contender'))).toBe(false);
    expect(harness.createSearchCalls()).toBe(1);

    release.resolve();
    const result = await first;
    expect(result.vault).toMatchObject({ state: 'ready', vaultPath: path.join(harness.root, 'primary') });
    expect(harness.runtime.status()).toMatchObject({ state: 'ready', vaultPath: path.join(harness.root, 'primary') });

    await expect(
      harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'late' }),
    ).rejects.toMatchObject({ code: 'vault_already_set' });
  });

  it('skips workspace open and cleans up when close() races with setup() before the workspace opens', async () => {
    const harness = await startUnsetRuntime();
    const createdPath = path.join(harness.root, 'aborted-early');

    const setupPromise = harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'aborted-early' });
    const closePromise = harness.runtime.close();

    await expect(setupPromise).rejects.toMatchObject({ code: 'vault_busy' });
    await closePromise;

    expect(harness.createSearchCalls()).toBe(0);
    expect(harness.closeSearch).not.toHaveBeenCalled();
    expect(harness.runtime.status()).toMatchObject({ state: 'stopped', vaultPath: null });
    expect(harness.runtime.activeVaultId()).toBeNull();
    expect(await exists(createdPath)).toBe(false);
    expect(await exists(path.join(harness.profilePath, 'vault-selection.json'))).toBe(false);
    expect(harness.log.records.filter((record) => record.message.includes('Vault services failed to start'))).toEqual([]);
  });

  it('waits for in-flight setup() during close(), closes the opened workspace, discards a newly created vault, and skips writing selection', async () => {
    const entered = deferred();
    const release = deferred();
    const order: string[] = [];
    const harness = await startUnsetRuntime({
      onCreateSearch: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    harness.closeSearch.mockImplementation(async () => {
      order.push('search-closed');
    });
    const createdPath = path.join(harness.root, 'racing-create');

    const setupPromise = harness.services.vaultSetup.setup({ action: 'create', location: harness.root, name: 'racing-create' });
    await entered.promise;

    let closeSettled = false;
    const closePromise = harness.runtime.close().then(() => {
      closeSettled = true;
      order.push('runtime-closed');
    });
    await flushMicrotasks();
    expect(harness.runtime.status().state).toBe('stopping');
    expect(closeSettled).toBe(false);

    release.resolve();
    await expect(setupPromise).rejects.toMatchObject({ code: 'vault_busy' });
    await closePromise;

    expect(closeSettled).toBe(true);
    expect(order).toEqual(['search-closed', 'runtime-closed']);
    expect(harness.closeSearch).toHaveBeenCalledTimes(1);
    expect(harness.runtime.status()).toMatchObject({ state: 'stopped', vaultPath: null });
    expect(harness.runtime.activeVaultId()).toBeNull();
    expect(await exists(createdPath)).toBe(false);
    expect(await exists(path.join(harness.profilePath, 'vault-selection.json'))).toBe(false);
    expect(harness.log.records.filter((record) => record.message.includes('Vault services failed to start'))).toEqual([]);
  });

  it('preserves an existing vault on disk while still closing the opened workspace before close() resolves', async () => {
    const entered = deferred();
    const release = deferred();
    const order: string[] = [];
    const harness = await startUnsetRuntime({
      onCreateSearch: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    harness.closeSearch.mockImplementation(async () => {
      order.push('search-closed');
    });
    const existingPath = path.join(harness.root, 'existing-vault');
    await mkdir(existingPath, { recursive: true });
    await writeVaultMarker(existingPath, 'XR Collector test');

    const setupPromise = harness.services.vaultSetup.setup({ action: 'open', path: existingPath });
    await entered.promise;

    let closeSettled = false;
    const closePromise = harness.runtime.close().then(() => {
      closeSettled = true;
      order.push('runtime-closed');
    });
    await flushMicrotasks();
    expect(closeSettled).toBe(false);

    release.resolve();
    await expect(setupPromise).rejects.toMatchObject({ code: 'vault_busy' });
    await closePromise;

    expect(order).toEqual(['search-closed', 'runtime-closed']);
    expect(harness.closeSearch).toHaveBeenCalledTimes(1);
    expect(harness.runtime.status()).toMatchObject({ state: 'stopped', vaultPath: null });
    expect(await readdir(existingPath)).toContain('xr-collector-vault.json');
    expect(await exists(path.join(harness.profilePath, 'vault-selection.json'))).toBe(false);
  });
});
