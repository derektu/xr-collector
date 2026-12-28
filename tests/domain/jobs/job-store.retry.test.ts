// Broken on Windows, quarantining a corrupt jobs.json fails on startup when antivirus or an indexer
// transiently locks the file instead of retrying through replaceFile.
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const faults = vi.hoisted(() => ({
  remainingEbusy: 0,
  quarantineRenames: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rename: async (...args: Parameters<typeof original.rename>) => {
      if (String(args[1]).includes('.corrupt-')) {
        faults.quarantineRenames += 1;
        if (faults.remainingEbusy > 0) {
          faults.remainingEbusy -= 1;
          throw Object.assign(new Error('EBUSY corrupt quarantine lock'), { code: 'EBUSY' });
        }
      }
      return original.rename(...args);
    },
  };
});

const roots: string[] = [];

beforeEach(() => {
  faults.remainingEbusy = 0;
  faults.quarantineRenames = 0;
});

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('JobStore.open corrupt quarantine retry semantics', () => {
  it('retries transient EBUSY errors when moving a corrupt jobs.json aside on startup', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-job-store-retry-'));
    roots.push(directory);
    await writeFile(path.join(directory, 'jobs.json'), '{not-valid-json', 'utf8');
    const log = recordingLog();
    faults.remainingEbusy = 2;

    const store = await JobStore.open(directory, PRODUCT_SOURCES, { event: () => undefined }, log);

    expect(store.list('/vault', 'vault-id')).toEqual([]);
    expect(faults.quarantineRenames).toBe(3);
    expect((await readdir(directory)).some((name) => name.startsWith('jobs.json.corrupt-'))).toBe(true);
    expect(log.records).toContainEqual(expect.objectContaining({ level: 'error', source: 'jobs' }));
  });
});
