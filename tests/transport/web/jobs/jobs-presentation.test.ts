// Broken, the Jobs page names work wrongly, shows the wrong icon, retry time or failure, or shows a check's progress before its total is known.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActiveJobOverviewEntry, FailedJobOverviewEntry } from '../../../../src/shared/jobs/job-types.js';
import { youtubeDeclaration } from '../../../../src/domain/sources/youtube/shared.js';
import {
  activeJobEntry,
  activeJobEntryLabel,
  failedJobEntry,
  failedJobEntryLabel,
} from '../../../../src/transport/web/jobs/jobs-presentation.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';

const target = youtubeDeclaration.urlCollection?.subscription?.targetNoun;

const activeEntry = (overrides: Partial<ActiveJobOverviewEntry>): ActiveJobOverviewEntry => ({
  jobId: 'j', type: 'youtube', role: 'item', title: null, url: 'https://www.youtube.com/watch?v=dQ8vR2kLm4E', publisher: null,
  progress: null, status: { state: 'queued' }, ...overrides,
});

const failedEntry = (overrides: Partial<FailedJobOverviewEntry>): FailedJobOverviewEntry => ({
  jobId: 'j', type: 'youtube', role: 'item', title: null, url: 'https://www.youtube.com/watch?v=dQ8vR2kLm4E', publisher: null,
  error: { code: 'no_subtitles', message: 'no subtitles' }, failedAt: '2026-10-20T02:35:00.000Z', ...overrides,
});

describe('jobs page rows (N69-T11)', () => {
  const timeZone = process.env.TZ;
  beforeEach(() => { process.env.TZ = 'Asia/Taipei'; });
  afterEach(() => { if (timeZone === undefined) delete process.env.TZ; else process.env.TZ = timeZone; });

  it('names a check, a subscription request and an item, with the address while the title is unknown', () => {
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'check', title: 'All-In Podcast' }))).toMatchObject({ title: 'All-In Podcast', named: true, work: { role: 'check', target } });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'add', url: 'https://www.youtube.com/@acquired' }))).toMatchObject({ title: 'youtube.com/@acquired', named: false, work: { role: 'add', target } });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({}))).toMatchObject({ title: 'youtube.com/watch?v=dQ8vR2kLm4E', named: false, work: { role: 'item', publisher: null } });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ title: 'Big Ideas 2026', publisher: 'ARK Invest' }))).toMatchObject({ title: 'Big Ideas 2026', work: { role: 'item', publisher: 'ARK Invest' } });
  });

  it('draws every entry with its source type\'s icon, whatever the work is', () => {
    for (const role of ['check', 'add', 'item'] as const) expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role })).icon).toBe('youtube');
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ type: 'unregistered', role: 'check', title: 'x' }))).toMatchObject({ icon: 'file', work: { role: 'check', target: null } });
    expect(failedJobEntry(PRODUCT_DECLARATIONS, failedEntry({ role: 'add' })).icon).toBe('youtube');
  });

  it('says what started work does, why it waits for a retry and when, and why failed work failed', () => {
    const lastError = { code: 'network_error', message: 'unreachable' };
    const retrying = { state: 'retrying' as const, at: '2026-10-20T02:35:00.000Z', cause: { reason: 'failed' as const, error: lastError, attempt: 2, maxAttempts: 3 } };
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ status: { state: 'queued' } }))).toMatchObject({ status: null, retry: null });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'check', status: { state: 'checking' } })).status).toEqual({ state: 'checking', adding: false });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'add', status: { state: 'checking' } })).status).toEqual({ state: 'checking', adding: true });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'check', status: { state: 'downloading' }, progress: { done: 2, total: 5 } }))).toMatchObject({ status: { state: 'downloading' }, progress: { done: 2, total: 5 } });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ status: retrying }))).toMatchObject({ status: { state: 'retrying', retryAt: '10:35' }, retry: { reason: 'failed', error: lastError, attempt: 2, maxAttempts: 3 } });
    expect(activeJobEntryLabel(PRODUCT_DECLARATIONS, activeEntry({ status: retrying })).retryReason).toMatchObject({ cause: 'failed' });
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ status: { state: 'retrying', at: '2026-10-20T02:42:00.000Z', cause: { reason: 'rate_limited' } } })))
      .toMatchObject({ status: { state: 'retrying', retryAt: '10:42' }, retry: { reason: 'rate_limited', source: 'YouTube' } });
    const error = { code: 'no_subtitles', message: 'no subtitles' };
    expect(failedJobEntry(PRODUCT_DECLARATIONS, failedEntry({ error }))).toMatchObject({ failure: error });
    expect(failedJobEntryLabel(PRODUCT_DECLARATIONS, failedEntry({ error })).reason)
      .toBe(youtubeDeclaration.failureLabels?.no_subtitles);
    expect(failedJobEntryLabel(PRODUCT_DECLARATIONS, failedEntry({ error: { code: 'unknown_code', message: 'raw failure' } })).reason)
      .toBe('raw failure');
  });

  it('shows a check\'s progress while it runs, also while it waits for a retry, once its total is known', () => {
    const progress = { done: 2, total: 5 };
    const retrying = { state: 'retrying' as const, at: '2026-10-20T02:42:00.000Z', cause: { reason: 'rate_limited' as const } };
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'check', status: retrying, progress })).progress).toEqual(progress);
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'check', status: { state: 'downloading' }, progress: { done: 0, total: 0 } })).progress).toBeNull();
    expect(activeJobEntry(PRODUCT_DECLARATIONS, activeEntry({ role: 'check', status: { state: 'queued' }, progress })).progress).toBeNull();
  });
});
