// Broken, a search engine that cannot start shows as a failure a rebuild could fix, or shows a local path instead of keeping it in the program log.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { fileSearchStateStore, startSearchRuntime } from '../../../src/domain/search/runtime.js';
import type { DocumentVault } from '../../../src/shared/documents/document-vault.js';
import { recordingLog } from '../../support/log.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('a search engine that cannot start is unavailable rather than failed, since a rebuild cannot help, and reports only a short reason, leaving the cause, such as a local path, to the program log', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-search-runtime-'));
  roots.push(root);
  const lexiconPath = path.join(root, 'missing-lexicon.txt');
  const log = recordingLog();
  const runtime = await startSearchRuntime({
    log,
    vault: {} as DocumentVault, lexiconPath, searchData: path.join(root, 'search'), vaultRoot: path.join(root, 'vault'),
  });
  expect(runtime.search.status()).toMatchObject({ state: 'unavailable', message: '無法啟動搜尋引擎。' });
  expect(log.records).toEqual([expect.objectContaining({ level: 'error', message: expect.stringContaining('missing-lexicon.txt') })]);
  await runtime.close();
});

it('fileSearchStateStore reads missing and non-object files safely, persists updates, and rejects corrupt JSON', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-search-state-'));
  roots.push(root);
  const statePath = path.join(root, 'nested', 'state.json');
  const store = fileSearchStateStore(statePath);

  expect(await store.load()).toEqual({ lastRebuiltAt: null });

  const rebuiltAt = '2026-12-18T00:00:00.000Z';
  await store.save({ lastRebuiltAt: rebuiltAt });
  expect(await store.load()).toEqual({ lastRebuiltAt: rebuiltAt });

  await writeFile(statePath, 'null', 'utf8');
  expect(await store.load()).toEqual({ lastRebuiltAt: null });

  await writeFile(statePath, '{not-json', 'utf8');
  await expect(store.load()).rejects.toThrow(SyntaxError);
});
