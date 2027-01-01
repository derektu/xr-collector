// Broken, a subscription collects the wrong videos, drops concurrent settings updates, or fails to hold pause, removal, draft, or public field boundaries.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_POLICY } from '../../../src/domain/sources/youtube/settings.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { everyDocument } from '../../support/document-vault-stubs.js';
import { readEventFiles } from '../../support/event-files.js';
import { TestResources, waitForJobSettled } from '../../support/job-harness.js';
import { createdSubscription } from '../../support/job-manager.js';
import { createYouTubeSubscriptionWorld, type YouTubeSubscriptionWorld } from '../../support/subscription-harness.js';
import { syntheticChannelId } from '../../support/synthetic-youtube.js';
import { eventually } from '../../support/wait.js';
import { transcriptDocument } from '../../support/youtube-documents.js';

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const resources = new TestResources();

afterEach(async () => {
  vi.restoreAllMocks();
  await resources.dispose();
});

async function settleAll(w: YouTubeSubscriptionWorld, submissions: { job: JobView }[]): Promise<JobView[]> {
  return Promise.all(submissions.map(({ job }) => waitForJobSettled(w.jobs, job.id)));
}

function collectedIds(w: YouTubeSubscriptionWorld): string[] {
  return [...w.documents.documents.keys()].sort();
}

describe('first subscription and range rules (S-T3)', () => {
  it('applies defaults on bare add, collects the newest uncollected videos within range, and leaves existing subscriptions untouched', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const id = w.source.addChannel('first');
    const ids = w.source.publish(id, 'f', w.clock.now, Array.from({ length: 30 }, (_, index) => 1 + 3 * index));
    w.source.channels.get(id)!.videos.unshift({ id: 'premiere000', publishedAt: '2026-10-20T00:00:00.000Z', upcoming: true });
    for (const existing of [ids[1]!, ids[3]!]) {
      await w.documents.add(transcriptDocument(await w.source.capture({ videoId: existing, canonicalUrl: `https://www.youtube.com/watch?v=${existing}` })));
    }
    w.source.captures.length = 0;

    const { first } = await w.subscribe('first');
    expect((await w.channelStore.list())[0]).toMatchObject({
      id,
      enabled: true,
      settings: { ...DEFAULT_POLICY, documentStatus: 'published' },
    });
    expect(first.scope).toEqual({ trigger: 'subscribe' });
    expect(w.jobs.get(first.items![0]!.jobId!).publishedNotBefore).toBe('2026-09-15T04:00:00.000Z');
    expect(first.items!.map((item) => item.sourceId)).toEqual([ids[0], ids[2], ...ids.slice(4, 10)]);
    expect(first).toMatchObject({ state: 'completed', result: { outcome: 'created' }, progress: { total: 8, created: 8 } });
    expect(w.source.captures).not.toContain('premiere000');

    await w.channels.setEnabled(id, false);
    const repeated = await waitForJobSettled(w.jobs, (await w.channels.add('@first')).job.id);
    expect(repeated.result).toEqual({ kind: 'add', outcome: 'existing', subscriptionId: id });
    expect((await w.channelStore.list())[0]).toMatchObject({ enabled: false });
  });

  it('skips an out-of-range video before downloading, re-collects when range widens, and prunes once it leaves the listing', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const id = w.source.addChannel('approx');
    const [inside, borderline] = w.source.publish(id, 'x', w.clock.now, [2, 45]);
    w.source.channels.get(id)!.videos[1]!.listedAt = new Date(w.clock.now.getTime() - 25 * DAY).toISOString();

    const { first } = await w.subscribe('approx');
    expect(first.items).toEqual([
      expect.objectContaining({ sourceId: inside, outcome: 'created' }),
      expect.objectContaining({ sourceId: borderline, state: 'completed', outcome: 'skipped', skipReason: 'out_of_range' }),
    ]);
    expect(first.progress).toMatchObject({ created: 1, skipped: 1, failed: 0 });
    expect(collectedIds(w)).toEqual([inside]);
    const skippedJobId = first.items!.find((item) => item.sourceId === borderline)!.jobId!;
    expect((await w.records.views.query({ jobId: skippedJobId, eventType: ['job.completed'] }, { vaultPath: w.root })).events[0])
      .toMatchObject({ severity: 'debug', outcome: 'skipped' });

    expect((await w.channelStore.list())[0]!.outOfRange).toEqual([{ key: borderline, before: '2026-09-15T04:00:00.000Z' }]);
    w.advance(HOUR);
    const [next] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(next).toMatchObject({ state: 'completed', result: { outcome: 'empty' }, items: [] });
    expect(w.store.list(w.root, 'vault-id').filter((job) => job.parentId === next!.id)).toHaveLength(0);

    await w.channels.updateSettings(id, { backfillDays: 60 });
    w.advance(HOUR);
    const [wider] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(wider!.items).toEqual([expect.objectContaining({ sourceId: borderline, outcome: 'created' })]);
    expect((await w.channelStore.list())[0]!.outOfRange).toEqual([{ key: borderline, before: '2026-09-15T04:00:00.000Z' }]);

    w.source.channels.get(id)!.videos.splice(1, 1);
    w.advance(HOUR);
    await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect((await w.channelStore.list())[0]!.outOfRange).toBeUndefined();
  });
});

describe('dispatching, deduplication, and queue limits (R-07, R-09)', () => {
  it('dispatches enabled or deduplicated requested subscriptions in order, rejects missing or paused ones, and handles empty enabled sets by trigger', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const one = w.source.addChannel('one');
    const two = w.source.addChannel('two');
    const three = w.source.addChannel('three');
    await w.subscribe('one');
    await w.subscribe('two');
    await w.subscribe('three');
    await w.channels.setEnabled(two, false);

    w.advance(10 * MINUTE);
    const dispatchedAt = w.clock.now;
    const enabled = await w.channels.startRun({ trigger: 'manual' });
    expect(enabled.map(({ job }) => job.source.id)).toEqual([one, three]);
    await settleAll(w, enabled);
    expect((await w.channelStore.get(one))!).toMatchObject({
      lastDispatchedAt: dispatchedAt.toISOString(),
      nextCheckAt: new Date(dispatchedAt.getTime() + DEFAULT_POLICY.intervalMinutes * MINUTE).toISOString(),
    });

    const requested = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [three, one, three] });
    expect(requested.map(({ job }) => job.source.id)).toEqual([three, one]);
    await settleAll(w, requested);

    await expect(w.channels.startRun({ trigger: 'manual', subscriptionIds: ['UCmissing'] })).rejects.toMatchObject({ code: 'subscription_not_found' });
    await expect(w.channels.startRun({ trigger: 'manual', subscriptionIds: [two] })).rejects.toMatchObject({ code: 'subscription_paused' });

    expect(await w.channels.remove(one)).toEqual({ documentsKept: 0, documentsDeleted: 0, documentsFailed: 0 });
    await w.channels.remove(two);
    await w.channels.remove(three);
    expect(await w.channels.list()).toEqual([]);
    await expect(w.channels.startRun({ trigger: 'manual' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await w.channels.startRun({ trigger: 'scheduled' })).toEqual([]);
  });

  it('joins an active check when another overlaps it, then picks up videos published meanwhile', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { capture: 1 });
    const id = w.source.addChannel('overlap');
    w.source.publish(id, 'a', w.clock.now, [1]);
    await w.subscribe('overlap');

    w.advance(30 * MINUTE);
    w.source.holdCaptures = true;
    const firstNew = w.source.publish(id, 'b', w.clock.now, [0.01]);
    const [running] = await w.channels.startRun({ trigger: 'scheduled' });
    await w.source.holds.reach(firstNew);

    w.advance(30 * MINUTE);
    const meanwhile = w.source.publish(id, 'c', w.clock.now, [0.001], 10);
    const [manual] = await w.channels.startRun({ trigger: 'manual' });
    const [scheduled] = await w.channels.startRun({ trigger: 'scheduled' });
    expect(manual).toMatchObject({ deduplicated: true, job: { id: running!.job.id } });
    expect(scheduled).toMatchObject({ deduplicated: true, job: { id: running!.job.id } });

    w.source.holdCaptures = false;
    w.source.release(firstNew[0]!);
    expect((await waitForJobSettled(w.jobs, running!.job.id)).items!.map((item) => item.sourceId)).toEqual(firstNew);
    w.advance(30 * MINUTE);
    const [next] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(next!.items!.map((item) => item.sourceId)).toEqual(meanwhile);
    expect(w.source.captures.filter((video) => video === firstNew[0])).toHaveLength(1);
  });

  it('fails videos that overflow the queue and collects them on the next check', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { capture: 1, maxQueued: 3 });
    const id = w.source.addChannel('crowded');
    const ids = w.source.publish(id, 'q', w.clock.now, [1, 2, 3, 4, 5]);
    w.source.holdCaptures = true;
    const first = waitForJobSettled(w.jobs, createdSubscription(await waitForJobSettled(w.jobs, (await w.channels.add('@crowded')).job.id)).followUpJobId);
    await w.source.holds.reach([ids[0]!]);
    w.source.holdCaptures = false;
    for (const video of w.source.holds.running()) w.source.release(video);
    const settled = await first;
    expect(settled.items!.filter((item) => item.error?.code === 'queue_full')).toHaveLength(2);

    w.advance(30 * MINUTE);
    await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(collectedIds(w)).toEqual([...ids].sort());
  });
});

describe('settings updates, concurrency, and apply-to-all (S-T7, A3, A5)', () => {
  it('uses settings in force when queued discovery starts and honors settings chosen at add time', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const blocker = w.source.addChannel('blocker');
    const id = w.source.addChannel('snapshot');
    w.source.publish(blocker, 'k', w.clock.now, [1]);
    await w.subscribe('blocker');
    await w.subscribe('snapshot');
    w.advance(HOUR);
    const ids = w.source.publish(id, 's', w.clock.now, Array.from({ length: 20 }, (_, index) => 1 + index));
    const release = w.holdDiscovery();
    const [held] = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [blocker] });
    await eventually(() => expect(w.jobs.get(held!.job.id).phase).toBe('discover'));
    const [queued] = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] });
    expect(queued!.job.state).toBe('queued');

    await w.channels.updateSettings(id, { backfillDays: 7, backfillMaxItems: 5 });
    release();
    const check = await waitForJobSettled(w.jobs, queued!.job.id);
    expect(check.items!.map((item) => item.sourceId)).toEqual(ids.slice(0, 5));
    expect(w.jobs.get(check.items![0]!.jobId!).publishedNotBefore).toBe('2026-10-08T05:00:00.000Z');
    await waitForJobSettled(w.jobs, held!.job.id);

    const chosen = w.source.addChannel('chosen');
    w.source.publish(chosen, 'c', w.clock.now, Array.from({ length: 8 }, (_, index) => 1 + 3 * index));
    const { first } = await w.subscribe('chosen', { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'published' });
    expect(first.scope).toEqual({ trigger: 'subscribe' });
    expect(first.progress).toMatchObject({ total: 5 });
    expect(w.jobs.get(first.items![0]!.jobId!).publishedNotBefore).toBe('2026-10-01T05:00:00.000Z');
    expect(await w.channelStore.get(chosen)).toMatchObject({
      settings: { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'published' },
      lastDispatchedAt: '2026-10-15T05:00:00.000Z',
      nextCheckAt: '2026-10-15T06:00:00.000Z',
    });
    await expect(w.channels.add('@chosen', { intervalMinutes: 7 })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('recomputes nextCheckAt when intervalMinutes changes, leaves it for other settings, and starts no job', async () => {
    const vaultEvents: string[] = [];
    const w = await createYouTubeSubscriptionWorld(resources, { onVaultEvent: (entry) => vaultEvents.push(entry.eventType) });
    w.source.addChannel('interval');
    const { id } = await w.subscribe('interval', { intervalMinutes: 180 });
    w.advance(40 * MINUTE);

    expect(await w.channels.updateSettings(id, { intervalMinutes: 60 })).toMatchObject({ nextCheckAt: '2026-10-15T05:00:00.000Z' });
    expect(await w.channels.updateSettings(id, { backfillDays: 60 })).toMatchObject({ nextCheckAt: '2026-10-15T05:00:00.000Z' });
    expect(w.jobs.list({ limit: 100 }).jobs).toHaveLength(2);
    await expect(w.channels.updateSettings(id, { backfillMaxItems: 101 })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(vaultEvents.filter((event) => event === 'subscription.settings_updated')).toHaveLength(2);
  });

  it('preserves every concurrent settings change and computes nextCheckAt from the newest interval', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    w.source.addChannel('busy');
    w.source.addChannel('apply-target');
    const { id } = await w.subscribe('busy', { intervalMinutes: 30 });
    const { id: other } = await w.subscribe('apply-target');
    w.advance(10 * MINUTE);

    await Promise.all([
      w.channels.updateSettings(id, { intervalMinutes: 180 }),
      w.channels.updateSettings(id, { backfillDays: 60 }),
      w.channels.updateSettings(id, { backfillMaxItems: 50 }),
      w.channels.applySettingsToAll(id),
    ]);
    const expectedSettings = { intervalMinutes: 180, backfillDays: 60, backfillMaxItems: 50, documentStatus: 'published' };
    expect(await w.channelStore.get(id)).toMatchObject({ settings: expectedSettings });
    expect(await w.channelStore.get(other)).toMatchObject({ settings: expectedSettings });

    w.advance(10 * MINUTE);
    const [started] = await Promise.all([
      w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] }),
      w.channels.updateSettings(id, { intervalMinutes: 1440 }),
    ]);
    expect(await w.channelStore.get(id)).toMatchObject({
      settings: { ...expectedSettings, intervalMinutes: 1440 },
      lastDispatchedAt: '2026-10-15T04:20:00.000Z',
      nextCheckAt: '2026-10-16T04:20:00.000Z',
    });
    await settleAll(w, started);
  });

  it('applies settings to all subscriptions of the same type, keeps paused ones paused, and starts nothing', async () => {
    const vaultEvents: string[] = [];
    const w = await createYouTubeSubscriptionWorld(resources, { onVaultEvent: (entry) => vaultEvents.push(entry.eventType) });
    w.source.addChannel('source');
    w.source.addChannel('other');
    w.source.addChannel('resting');
    const { id: source } = await w.subscribe('source', { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'draft' });
    const { id: other } = await w.subscribe('other');
    const { id: paused } = await w.subscribe('resting');
    await w.channels.setEnabled(paused, false);
    const jobsBefore = w.jobs.list({ limit: 100 }).jobs.length;
    w.advance(10 * MINUTE);

    expect(await w.channels.applySettingsToAll(source)).toEqual({ updated: 2, paused: 1 });
    const applied = { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'draft' };
    expect(await w.channelStore.get(other)).toMatchObject({ settings: applied, enabled: true, nextCheckAt: '2026-10-15T05:00:00.000Z' });
    expect(await w.channelStore.get(paused)).toMatchObject({ settings: applied, enabled: false, nextCheckAt: null });
    expect(w.jobs.list({ limit: 100 }).jobs).toHaveLength(jobsBefore);
    expect(vaultEvents).toContain('subscription.settings_applied');
    await expect(w.channels.applySettingsToAll('UCmissing')).rejects.toMatchObject({ code: 'subscription_not_found' });
  });
});

describe('pause, resume and remove races (S-T8, S-T9)', () => {
  it('skips a queued channel job when its subscription is paused', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const blocker = w.source.addChannel('blocker');
    const target = w.source.addChannel('target');
    w.source.publish(blocker, 'k', w.clock.now, [1]);
    w.source.publish(target, 't', w.clock.now, [1]);
    await w.subscribe('blocker');
    await w.subscribe('target');
    w.advance(HOUR);
    const release = w.holdDiscovery();
    const [first, second] = await w.channels.startRun({ trigger: 'scheduled' });
    expect(second!.job.state).toBe('queued');

    await w.channels.setEnabled(target, false);
    expect(await waitForJobSettled(w.jobs, second!.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    release();
    await waitForJobSettled(w.jobs, first!.job.id);
  });

  it('skips unstarted videos, lets a running capture finish, discards discovery seeing the pause, and resumes remaining items', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { capture: 1 });
    const id = w.source.addChannel('pausing');
    const ids = w.source.publish(id, 'p', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await waitForJobSettled(w.jobs, (await w.channels.add('@pausing')).job.id);
    const jobId = createdSubscription(added).followUpJobId;
    await w.source.holds.reach([ids[0]!]);

    await w.channels.setEnabled(id, false);
    w.source.release(ids[0]!);
    const paused = await waitForJobSettled(w.jobs, jobId);
    expect(paused.items!.map((item) => [item.sourceId, item.outcome, item.outcome === 'skipped' ? item.skipReason : undefined])).toEqual([
      [ids[0], 'created', undefined],
      [ids[1], 'skipped', 'subscription_paused'],
      [ids[2], 'skipped', 'subscription_paused'],
    ]);
    expect(collectedIds(w)).toEqual([ids[0]]);

    w.source.holdCaptures = false;
    await w.channels.updateSettings(id, { backfillDays: 7, backfillMaxItems: 5 });
    const resumed = await w.channels.setEnabled(id, true);
    expect(resumed.subscription).toMatchObject({ enabled: true, settings: { backfillDays: 7, backfillMaxItems: 5 } });
    const check = await waitForJobSettled(w.jobs, resumed.submission!.job.id);
    expect(check).toMatchObject({ scope: { trigger: 'resume' } });
    expect(check.items!.map((item) => item.sourceId)).toEqual([ids[1], ids[2]]);

    const release = w.holdDiscovery();
    w.advance(HOUR);
    const [during] = await w.channels.startRun({ trigger: 'manual' });
    await eventually(() => expect(w.jobs.get(during!.job.id).phase).toBe('discover'));
    await w.channels.setEnabled(id, false);
    release();
    expect(await waitForJobSettled(w.jobs, during!.job.id)).toMatchObject({ result: { outcome: 'skipped', skipReason: 'subscription_paused' }, items: null });
  });

  it('starts a new check when resumed while a video of the paused job is still capturing', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { capture: 1 });
    const id = w.source.addChannel('quick');
    const ids = w.source.publish(id, 'u', w.clock.now, [1, 2, 3, 4]);
    w.source.holdCaptures = true;
    const added = await waitForJobSettled(w.jobs, (await w.channels.add('@quick')).job.id);
    const oldJobId = createdSubscription(added).followUpJobId;
    await w.source.holds.reach([ids[0]!]);

    await w.channels.setEnabled(id, false);
    const resumed = await w.channels.setEnabled(id, true);
    expect(resumed.submission).toMatchObject({ deduplicated: false, job: { scope: { trigger: 'resume' } } });
    expect(resumed.submission!.job.id).not.toBe(oldJobId);
    expect((await w.channels.listSubscriptions())[0]!.activeJob?.id).toBe(resumed.submission!.job.id);

    w.source.holdCaptures = false;
    w.source.release(ids[0]!);
    expect((await waitForJobSettled(w.jobs, oldJobId)).items!.map((item) => item.outcome)).toEqual(['created', 'skipped', 'skipped', 'skipped']);
    await waitForJobSettled(w.jobs, resumed.submission!.job.id);
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(collectedIds(w)).toEqual([...ids].sort());
  });

  it('runs the first check when a channel is subscribed again right after removal', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { capture: 1 });
    const id = w.source.addChannel('again2');
    const ids = w.source.publish(id, 'y', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await waitForJobSettled(w.jobs, (await w.channels.add('@again2')).job.id);
    const oldJobId = createdSubscription(added).followUpJobId;
    await w.source.holds.reach([ids[0]!]);

    await w.channels.remove(id);
    const again = await waitForJobSettled(w.jobs, (await w.channels.add('@again2')).job.id);
    expect(again.result).toMatchObject({ outcome: 'created' });
    const againFollowUp = createdSubscription(again).followUpJobId;
    expect(againFollowUp).not.toBe(oldJobId);

    w.source.holdCaptures = false;
    w.source.release(ids[0]!);
    const first = await waitForJobSettled(w.jobs, againFollowUp);
    expect(first).toMatchObject({ scope: { trigger: 'subscribe' } });
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(collectedIds(w)).toEqual([...ids].sort());
  });

  it('discards what a stopped discovery found even when the channel is enabled again before it returns', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const id = w.source.addChannel('racing');
    w.source.publish(id, 'z', w.clock.now, [1]);
    await w.subscribe('racing');
    const release = w.holdDiscovery();
    w.advance(HOUR);
    const fresh = w.source.publish(id, 'n', w.clock.now, [0.01], 5);
    const [old] = await w.channels.startRun({ trigger: 'manual' });
    await eventually(() => expect(w.jobs.get(old!.job.id).phase).toBe('discover'));

    await w.channels.setEnabled(id, false);
    const resumed = await w.channels.setEnabled(id, true);
    release();
    expect(await waitForJobSettled(w.jobs, old!.job.id)).toMatchObject({ result: { outcome: 'skipped', skipReason: 'subscription_paused' }, items: null });
    const check = await waitForJobSettled(w.jobs, resumed.submission!.job.id);
    expect(check.scope).toEqual({ trigger: 'resume' });
    expect(check.items!.map((item) => item.sourceId)).toEqual(fresh);
  });

  it('removes a subscription, keeps its documents, drops in-flight capture output, and persists pause and removal across restart', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { capture: 1 });
    const leaving = w.source.addChannel('leaving');
    const ids = w.source.publish(leaving, 'l', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await waitForJobSettled(w.jobs, (await w.channels.add('@leaving')).job.id);
    await w.source.holds.reach([ids[0]!]);
    w.source.release(ids[0]!);
    await w.source.holds.reach([ids[1]!]);

    expect(await w.channels.remove(leaving)).toEqual({ documentsKept: 1, documentsDeleted: 0, documentsFailed: 0 });
    w.source.release(ids[1]!);
    const removed = await waitForJobSettled(w.jobs, createdSubscription(added).followUpJobId);
    expect(removed.items!.map((item) => item.outcome === 'skipped' ? item.skipReason : item.outcome)).toEqual(['created', 'subscription_removed', 'subscription_removed']);
    expect(collectedIds(w)).toEqual([ids[0]]);
    await expect(w.channels.remove(leaving)).rejects.toMatchObject({ code: 'subscription_not_found' });

    w.source.holdCaptures = false;
    const kept = w.source.addChannel('kept');
    const paused = w.source.addChannel('rest');
    w.source.publish(kept, 'k', w.clock.now, [1]);
    w.source.publish(paused, 'z', w.clock.now, [1]);
    await w.subscribe('kept');
    await w.subscribe('rest');
    await w.channels.setEnabled(paused, false);

    await w.restart();
    w.advance(HOUR);
    expect((await w.channelStore.list()).map((channel) => [channel.id, channel.enabled])).toEqual([[kept, true], [paused, false]]);
    const submissions = await w.channels.startRun({ trigger: 'scheduled' });
    expect(submissions.map(({ job }) => job.source.id)).toEqual([kept]);
    await settleAll(w, submissions);
  });

  it('records subscribing, pausing, resuming and removing as events (S-T12)', async () => {
    const directory = await resources.tempDir('xr-subscription-events-');
    const w = await createYouTubeSubscriptionWorld(resources, { jobsDirectory: directory });
    const id = w.source.addChannel('events');
    await w.subscribe('events');
    await w.channels.setEnabled(id, false);
    const resumed = await w.channels.setEnabled(id, true);
    await waitForJobSettled(w.jobs, resumed.submission!.job.id);
    await w.channels.remove(id);
    await w.records.activity.flush();

    const events = await readEventFiles(directory);
    expect(events.filter((event) => event.eventType.startsWith('subscription.'))).toEqual([
      expect.objectContaining({ eventType: 'subscription.added', sourceId: syntheticChannelId('events'), jobId: null, severity: 'info' }),
      expect.objectContaining({ eventType: 'subscription.paused', severity: 'info' }),
      expect.objectContaining({ eventType: 'subscription.resumed', severity: 'info' }),
      expect.objectContaining({ eventType: 'subscription.removed', severity: 'info' }),
    ]);
  });
});

describe('pending subscriptions, partial deletion failures, single-item rejection, draft preservation, and public fields', () => {
  it('lists an in-flight add job in pendingSubscriptions, replaces it on success, and drops it on failure', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const alpha = w.source.addChannel('alpha', '【合成】頻道 A');
    w.source.publish(alpha, 'a', w.clock.now, [1]);
    let release: () => void = () => undefined;
    resources.onDispose(() => release());
    const resolving = new Promise<void>((resolve) => { release = resolve; });
    const resolve = w.source.resolveChannel.bind(w.source);
    vi.spyOn(w.source, 'resolveChannel').mockImplementation(async (url) => { await resolving; return resolve(url); });

    const accepted = await w.channels.add('@alpha');
    expect(await w.channels.listSubscriptions()).toEqual([]);
    expect(await w.channels.pendingSubscriptions()).toEqual([{
      type: 'youtube',
      jobId: accepted.job.id,
      url: accepted.job.source.url,
      title: null,
      checkStatus: expect.objectContaining({ state: expect.stringMatching(/^(queued|adding)$/u) }),
    }]);

    release();
    const added = await waitForJobSettled(w.jobs, accepted.job.id);
    await waitForJobSettled(w.jobs, createdSubscription(added).followUpJobId);
    expect(await w.channels.pendingSubscriptions()).toEqual([]);
    expect((await w.channels.listSubscriptions()).map((entry) => entry.id)).toEqual([alpha]);

    vi.restoreAllMocks();
    const missing = await w.channels.add('@missing');
    const failed = await waitForJobSettled(w.jobs, missing.job.id);
    expect(failed).toMatchObject({ state: 'failed', error: { code: 'invalid_subscription' } });
    expect(await w.channels.pendingSubscriptions()).toEqual([]);
    const events = (await w.records.views.query({ limit: 200 }, { vaultPath: w.root })).events;
    expect(events.some((event) => event.jobId === missing.job.id && event.severity === 'error')).toBe(true);
  });

  it('reports documentsFailed, lists removals, and records a warning event when removing fails to delete some documents', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { realVault: true, failDeleting: (id) => id.endsWith('2') });
    const leaving = w.source.addChannel('leaving', '【合成】要移除');
    const videos = w.source.publish(leaving, 'l', w.clock.now, [1, 2, 3]);
    await w.subscribe('leaving');
    const failing = videos.filter((id) => id.endsWith('2'));
    expect(failing).toHaveLength(1);

    const removed = await w.channels.remove(leaving, { documents: 'delete' });
    expect(removed).toEqual({ documentsKept: 1, documentsDeleted: 2, documentsFailed: 1 });
    expect((await everyDocument(w.documentService)).map((doc) => doc.sourceId)).toEqual(failing);
    expect(await w.channels.listSubscriptions()).toEqual([]);
    expect(await w.channels.listRemovals()).toEqual([expect.objectContaining({ id: leaving, title: '【合成】要移除' })]);
    const events = (await w.records.views.query({ limit: 200 }, { vaultPath: w.root })).events;
    expect(events.find((entry) => entry.eventType === 'subscription.removed'))
      .toMatchObject({ severity: 'warning', message: '已移除「【合成】要移除」，刪除 2 份文件，1 份無法刪除。' });
  });

  it('rejects a single-item URL on preview and add with invalid_subscription', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    await expect(w.channels.preview(videoUrl)).rejects.toMatchObject({ code: 'invalid_subscription' });
    await expect(w.channels.add(videoUrl)).rejects.toMatchObject({ code: 'invalid_subscription' });
  });

  it('preserves chosen draft status for subscriptions, single items and retried jobs without altering already saved documents (#311)', async () => {
    const w = await createYouTubeSubscriptionWorld(resources, { realVault: true });
    const statusOf = async (videoId: string) => (await w.documentService.read(`youtube:${videoId}`)).status;
    const draftsId = w.source.addChannel('drafts');
    const finalsId = w.source.addChannel('finals');
    const [draftVideo] = w.source.publish(draftsId, 'd', w.clock.now, [1]);
    const [finalVideo] = w.source.publish(finalsId, 'f', w.clock.now, [1]);

    await w.subscribe('drafts', { documentStatus: 'draft' });
    await w.subscribe('finals');
    expect([await statusOf(draftVideo!), await statusOf(finalVideo!)]).toEqual(['draft', 'published']);

    const updated = await w.channels.updateSettings(draftsId, { documentStatus: 'published' });
    expect(updated.settings.documentStatus).toBe('published');
    expect(await statusOf(draftVideo!)).toBe('draft');

    const [chosen] = w.source.publish(finalsId, 'c', w.clock.now, [0], 50);
    const [plain] = w.source.publish(finalsId, 'p', w.clock.now, [0], 51);
    const [retried] = w.source.publish(finalsId, 'r', w.clock.now, [0], 52);
    await waitForJobSettled(w.jobs, (await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${chosen}`, 'draft')).job.id);
    await waitForJobSettled(w.jobs, (await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${plain}`)).job.id);
    expect([await statusOf(chosen!), await statusOf(plain!)]).toEqual(['draft', 'published']);

    await waitForJobSettled(w.jobs, (await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${chosen}`, 'published')).job.id);
    expect(await statusOf(chosen!)).toBe('draft');

    w.source.failures.set(retried!, new CollectorError('network_error', '無法連線。'));
    const failed = await waitForJobSettled(w.jobs, (await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${retried}`, 'draft')).job.id);
    expect(failed.state).toBe('failed');
    w.source.failures.delete(retried!);
    await waitForJobSettled(w.jobs, (await w.jobs.retry(failed.id)).job.id);
    expect(await statusOf(retried!)).toBe('draft');
  });

  it('strips internal outOfRange and failures from updateSettings and setEnabled results', async () => {
    const w = await createYouTubeSubscriptionWorld(resources);
    const id = w.source.addChannel('alpha');
    const [, failed, old] = w.source.publish(id, 'f', w.clock.now, [1, 2, 45]);
    w.source.channels.get(id)!.videos.find((video) => video.id === old)!.listedAt = new Date(w.clock.now.getTime() - 5 * DAY).toISOString();
    w.source.failures.set(failed!, new CollectorError('no_subtitles', '這支影片沒有可用的字幕。'));
    await w.subscribe('alpha');

    const stored = (await w.channelStore.list())[0]!;
    expect(stored.outOfRange).toEqual([expect.objectContaining({ key: old })]);
    expect(stored.failures).toEqual([expect.objectContaining({ key: failed })]);

    const patched = await w.channels.updateSettings(id, { backfillMaxItems: 15 });
    expect(patched).not.toHaveProperty('outOfRange');
    expect(patched).not.toHaveProperty('failures');

    const paused = await w.channels.setEnabled(id, false);
    expect(paused.subscription).not.toHaveProperty('outOfRange');
    expect(paused.subscription).not.toHaveProperty('failures');
  });
});
