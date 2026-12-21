// Broken, a job that keeps crashing the App is resumed forever, a check waiting on its videos is blamed for their crashes,
// one channel address in another letter case starts a second request, or two videos whose IDs differ only in case are
// collected as one.
import { describe, expect, it } from 'vitest';
import { inOwnStep, jobKey, roleView, workKey, type RoleJob } from '../../../src/shared/jobs/job-role.js';
import type { CollectionJob, JobPhase, JobRole } from '../../../src/shared/jobs/job-types.js';
import { JOB_PHASES } from '../../../src/shared/jobs/job-values.js';
import { PRODUCT_DECLARATIONS } from '../../support/product-sources.js';

function running(kind: string, phase: JobPhase | null): RoleJob & Pick<CollectionJob, 'state' | 'phase'> {
  return {
    kind, state: 'running', phase, parentId: null, scope: null, progress: null, result: null,
    source: { type: kind.slice(0, kind.indexOf('.')), id: 'UC1', url: 'https://www.youtube.com/@one', title: null, publisher: null },
  };
}

function addJob(type: 'youtube' | 'rss', url: string): RoleJob {
  return {
    kind: type === 'youtube' ? 'youtube.channel-add' : 'rss.feed-add',
    parentId: null, scope: null, progress: null, result: null,
    source: { type, id: null, url, title: null, publisher: null },
  };
}

describe('inOwnStep', () => {
  it('counts a check past discovery as not in its own step, since it only waits for its items', () => {
    expect(inOwnStep(PRODUCT_DECLARATIONS, running('youtube.channel', 'discover'))).toBe(true);
    expect(inOwnStep(PRODUCT_DECLARATIONS, running('youtube.channel', 'capture'))).toBe(false);
  });

  it('maps every declared JobPhase to exactly its owning role and rejects other roles', () => {
    const ownerByPhase: Record<JobPhase, JobRole> = {
      resolve: 'add',
      discover: 'check',
      capture: 'item',
      save: 'item',
      index: 'item',
    };
    const kindByRole: Record<JobRole, string> = {
      item: 'youtube.video',
      check: 'youtube.channel',
      add: 'youtube.channel-add',
    };
    for (const phase of JOB_PHASES) {
      const owner = ownerByPhase[phase];
      for (const [role, kind] of Object.entries(kindByRole) as Array<[JobRole, string]>) {
        expect(inOwnStep(PRODUCT_DECLARATIONS, running(kind, phase)), `${phase}/${role}`).toBe(role === owner);
      }
    }
  });

  it('counts a running job of an unregistered type as in its own step whenever it has a phase, so a stop during it counts as unclean', () => {
    for (const phase of JOB_PHASES) {
      expect(inOwnStep(PRODUCT_DECLARATIONS, running('gone.item', phase))).toBe(true);
    }
    expect(inOwnStep(PRODUCT_DECLARATIONS, running('gone.item', null))).toBe(false);
  });
});

describe('workKey and jobKey', () => {
  it('keeps target letter case in workKey so callers decide address normalization per source type', () => {
    expect(workKey('rss', 'add', 'https://example.test/Feed')).not.toBe(workKey('rss', 'add', 'https://example.test/feed'));
    expect(workKey('youtube', 'item', 'AbCdEfGhIjK')).not.toBe(workKey('youtube', 'item', 'abcdefghijk'));
    expect(workKey('youtube', 'check', 'UCAbC')).not.toBe(workKey('youtube', 'check', 'UCabc'));
  });

  it('normalizes scheme and host case for RSS additions while preserving path and query case', () => {
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('rss', 'HTTPS://EXAMPLE.TEST:443/Feed?Key=Val')))
      .toBe(jobKey(PRODUCT_DECLARATIONS, addJob('rss', 'https://example.test/Feed?Key=Val')));
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('rss', 'https://example.test/Feed')))
      .not.toBe(jobKey(PRODUCT_DECLARATIONS, addJob('rss', 'https://example.test/feed')));
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('rss', 'https://example.test/feed?Key=Val')))
      .not.toBe(jobKey(PRODUCT_DECLARATIONS, addJob('rss', 'https://example.test/feed?key=val')));
  });

  it('treats YouTube handle, /c/ and /user/ paths case-insensitively while preserving /channel/<id> case', () => {
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.YouTube.com/@One')))
      .toBe(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/@one')));
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/c/MyChannel')))
      .toBe(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/c/mychannel')));
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/user/MyUser')))
      .toBe(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/user/myuser')));
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.YouTube.com/channel/UCAbC123')))
      .toBe(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/channel/UCAbC123')));
    expect(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/channel/UCAbC123')))
      .not.toBe(jobKey(PRODUCT_DECLARATIONS, addJob('youtube', 'https://www.youtube.com/channel/UCabc123')));
  });
});

describe('roleView', () => {
  it('reads subscriptionId from an add job result by its discriminant kind and falls back to source.id otherwise', () => {
    const resolved: RoleJob = {
      ...addJob('youtube', 'https://www.youtube.com/@one'),
      result: { kind: 'add', outcome: 'created', subscriptionId: 'UC-from-result', followUpJobId: 'check-1' },
    };
    const skipped: RoleJob = {
      ...addJob('youtube', 'https://www.youtube.com/@one'),
      source: { type: 'youtube', id: 'UC-from-source', url: 'https://www.youtube.com/@one', title: 'One', publisher: null },
      result: { kind: 'skipped', outcome: 'skipped', skipReason: 'subscription_removed' },
    };
    expect(roleView(PRODUCT_DECLARATIONS, resolved)).toMatchObject({ role: 'add', subscriptionId: 'UC-from-result' });
    expect(roleView(PRODUCT_DECLARATIONS, skipped)).toMatchObject({ role: 'add', subscriptionId: 'UC-from-source' });
  });
});
