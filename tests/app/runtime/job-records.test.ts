// Broken, log lines lose the titles their jobs learned later, open screens miss recorded events, or an activity close failure prevents jobs.json from flushing.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Change } from '../../../src/shared/api/changes.js';
import type { CollectionJob } from '../../../src/shared/jobs/job-types.js';
import { openJobRecords } from '../../../src/app/runtime/job-records.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { recordingLog } from '../../support/log.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const VAULT = '/vaults/records';
const VAULT_ID = 'vault-id';
const NOW = new Date('2026-10-15T06:00:00.000Z');

function job(id: string, title: string | null): CollectionJob {
  return {
    id, kind: 'youtube.video', state: 'running', phase: 'capture', vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
    source: { type: 'youtube', id, url: `https://example.test/${id}`, title, publisher: null },
    createdAt: NOW.toISOString(), startedAt: NOW.toISOString(), finishedAt: null, updatedAt: NOW.toISOString(),
    progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
    retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
  };
}

describe('job records', () => {
  it('shows the title a job learned after its events were written, and notes each recorded event', async () => {
    const changes: Change[] = [];
    const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now: () => NOW, noteChange: (change) => changes.push(change) });
    records.jobs.put(job('video', null));
    records.jobs.event({ eventType: 'job.started', message: '開始', vaultPath: VAULT, jobId: 'video' });
    records.jobs.put(job('video', '後來知道的標題'));
    const [started] = (await records.views.query({}, { vaultPath: VAULT })).events;
    expect(started).toMatchObject({ eventType: 'job.started', sourceTitle: '後來知道的標題' });
    expect(changes.filter((change) => change.kind === 'activity')).toHaveLength(1);
  });

  it('still closes and flushes jobs.json when activity.close rejects', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-job-records-'));
    roots.push(directory);
    const records = await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog(), now: () => NOW });
    records.jobs.put(job('flush-me', 'Saved on close'));
    const activityError = new Error('activity close failed');
    vi.spyOn(records.activity, 'close').mockRejectedValueOnce(activityError);
    const jobsClose = vi.spyOn(records.jobs, 'close');

    await expect(records.close()).rejects.toBe(activityError);
    expect(jobsClose).toHaveBeenCalledOnce();
    const persisted = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')) as { jobs: Array<{ id: string }> };
    expect(persisted.jobs.map((entry) => entry.id)).toEqual(['flush-me']);
  });
});
