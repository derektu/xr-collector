// Broken, persisted job results without a valid discriminant kind silently load as ambiguous records.
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

function storedJob(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'job-1',
    kind: 'youtube.video',
    state: 'completed',
    phase: null,
    vaultPath: '/vault',
    vaultId: 'vault-id',
    parentId: null,
    source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: 'Title', publisher: null },
    createdAt: '2026-10-15T06:00:00.000Z',
    startedAt: '2026-10-15T06:00:01.000Z',
    finishedAt: '2026-10-15T06:00:02.000Z',
    updatedAt: '2026-10-15T06:00:02.000Z',
    progress: null,
    scope: null,
    publishedNotBefore: null,
    documentStatus: 'published',
    items: null,
    result: { kind: 'item', outcome: 'created', documentId: 'youtube:v1', indexed: true },
    error: null,
    retry: null,
    wait: null,
    recovery: null,
    checkpoint: null,
    retryOf: null,
    dismissedAt: null,
    retriedBy: null,
    ...overrides,
  };
}

describe('JobStore result persistence', () => {
  it('loads all five discriminated JobResult kinds faithfully', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-job-store-valid-'));
    directories.push(directory);
    const payload = {
      version: 1,
      jobs: [
        storedJob({ id: 'valid-item', result: { kind: 'item', outcome: 'created', documentId: 'youtube:v1', indexed: true } }),
        storedJob({ id: 'valid-add', kind: 'youtube.channel-add', result: { kind: 'add', outcome: 'created', subscriptionId: 'UC1', followUpJobId: 'check-1' } }),
        storedJob({ id: 'valid-check', kind: 'youtube.channel', result: { kind: 'check', outcome: 'empty' } }),
        storedJob({ id: 'valid-skipped', result: { kind: 'skipped', outcome: 'skipped', skipReason: 'deleted' } }),
        storedJob({ id: 'valid-failed', state: 'failed', result: { kind: 'failed', outcome: 'failed' } }),
      ],
    };
    await writeFile(path.join(directory, 'jobs.json'), JSON.stringify(payload), 'utf8');

    const store = await JobStore.open(directory, PRODUCT_SOURCES, { event: () => undefined }, recordingLog());
    const ids = store.list('/vault', 'vault-id').map((job) => job.id).sort();
    expect(ids).toEqual(['valid-add', 'valid-check', 'valid-failed', 'valid-item', 'valid-skipped']);
    expect(store.get('valid-add')?.result).toEqual({
      kind: 'add', outcome: 'created', subscriptionId: 'UC1', followUpJobId: 'check-1',
    });
  });

  it.each([
    ['missing kind discriminant', { outcome: 'created', documentId: 'youtube:v2', indexed: true }],
    ['mismatched check kind and outcome', { kind: 'check', outcome: 'failed' }],
    ['mismatched skipped kind and outcome', { kind: 'skipped', outcome: 'created', skipReason: 'deleted' }],
    ['mismatched failed kind and outcome', { kind: 'failed', outcome: 'created' }],
  ])('quarantines jobs.json as corrupt when a stored result has %s', async (_label, invalidResult) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-job-store-invalid-'));
    directories.push(directory);
    await writeFile(
      path.join(directory, 'jobs.json'),
      JSON.stringify({ version: 1, jobs: [storedJob({ id: 'bad', result: invalidResult })] }),
      'utf8',
    );
    const log = recordingLog();

    const store = await JobStore.open(directory, PRODUCT_SOURCES, { event: () => undefined }, log);
    expect(store.list('/vault', 'vault-id')).toEqual([]);
    expect((await readdir(directory)).some((name) => name.startsWith('jobs.json.corrupt-'))).toBe(true);
    expect(log.records).toContainEqual(expect.objectContaining({ level: 'error', source: 'jobs' }));
  });
});
