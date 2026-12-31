// Broken, old document catalogs fill the disk, another Vault's catalog or the search data is deleted,
// or a damaged catalog keeps the Vault from opening.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { catalogFile, openCatalogFile } from '../../../../src/domain/vault/documents/catalog-file.js';
import { searchDataFiles } from '../../../../src/domain/search/search-projection.js';
import { recordingLog } from '../../../support/log.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function profileFolder(): Promise<{ root: string; profile: string; catalogData: string; vaultRoot: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-catalog-file-'));
  roots.push(root);
  const profile = path.join(root, 'profile');
  await mkdir(profile, { recursive: true });
  return { root, profile, catalogData: path.join(profile, 'catalog'), vaultRoot: path.join(root, 'vault') };
}

it('keeps the current version of this Vault and deletes its other versions, leaving other Vaults and the search data alone', async () => {
  const { root, profile, catalogData, vaultRoot } = await profileFolder();
  const current = catalogFile(catalogData, vaultRoot);
  const otherVersion = current.replace(/-v\d+\.sqlite$/u, '-v0.sqlite');
  const search = searchDataFiles(path.join(profile, 'search'), vaultRoot);
  const kept = [catalogFile(catalogData, path.join(root, 'other-vault')), search.database, search.state, path.join(profile, 'settings.json')];
  for (const file of [...kept, otherVersion, `${otherVersion}-wal`]) await writeFile(file, '');

  const catalog = await openCatalogFile({ catalogData, vaultRoot, log: recordingLog() });
  try {
    expect((await readdir(profile)).filter((name) => !name.startsWith(path.basename(current))).sort())
      .toEqual(kept.map((entry) => path.basename(entry)).sort());
  } finally {
    catalog.close();
  }
});

it('replaces a catalog file that is not a database with an empty catalog, which the Vault then fills from its files', async () => {
  const { catalogData, vaultRoot } = await profileFolder();
  await writeFile(catalogFile(catalogData, vaultRoot), 'not a database '.repeat(100));

  const catalog = await openCatalogFile({ catalogData, vaultRoot, log: recordingLog() });
  try {
    expect(catalog.versions()).toEqual([]);
  } finally {
    catalog.close();
  }
});
