// Broken, old search databases fill the disk, or another Vault's search data is deleted.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { prepareSearchData, searchDataFiles } from '../../../src/domain/search/search-projection.js';
import { recordingLog } from '../../support/log.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it('keeps the current version of this Vault and deletes its other versions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-search-database-'));
  roots.push(root);
  const profile = path.join(root, 'profile');
  const searchData = path.join(profile, 'search');
  const vaultRoot = path.join(root, 'vault');
  const current = searchDataFiles(searchData, vaultRoot);
  const otherVersion = current.database.replace(/-v\d+\.sqlite$/u, '-v1');
  const otherVault = searchDataFiles(searchData, path.join(root, 'other-vault'));
  await mkdir(otherVersion, { recursive: true });
  const kept = [current.database, `${current.database}-wal`, `${current.database}-shm`, current.state,
    otherVault.database, otherVault.state, path.join(profile, 'settings.json')];
  for (const file of [...kept, `${otherVersion}-state.json`, `${otherVersion}.pid`]) await writeFile(file, '');

  expect(await prepareSearchData({ log: recordingLog(), searchData, vaultRoot })).toEqual(current);

  expect((await readdir(profile)).sort()).toEqual(kept.map((entry) => path.basename(entry)).sort());
});
