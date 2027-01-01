// Broken, live JobManager states (downloading, queued, cooldown, retrying, slot contention, or interrupted errors) map to the wrong subscription status.
import { afterEach, describe, expect, it } from 'vitest';
import type { Pacing, PacingEvent } from '../../../src/domain/pacing/pacing-gate.js';
import type { PacingStatus } from '../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { TestResources, waitForJobSettled } from '../../support/job-harness.js';
import { createdSubscription } from '../../support/job-manager.js';
import { createYouTubeSubscriptionWorld } from '../../support/subscription-harness.js';
import { stoppedTimers } from '../../support/timers.js';
import { eventually } from '../../support/wait.js';

const MINUTE = 60_000;
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

class ScriptedPacing implements Pacing {
  readonly group = 'youtube';
  private listener: ((event: PacingEvent) => void) | null = null;
  private until: string | null = null;
  status(): PacingStatus {
    return this.until
      ? { state: 'cooldown', cooldownUntil: this.until, level: 1, waitRangeMs: { min: 0, max: 0 } }
      : { state: 'idle', level: 0, waitRangeMs: { min: 0, max: 0 } };
  }
  subscribe(listener: (event: PacingEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = null; };
  }
  async close(): Promise<void> {}
  limit(until: string): void {
    this.until = until;
    this.listener?.({ type: 'rate_limited', until, level: 1 });
  }
}

async function createStatusWorld(options: { maxAttempts?: number; capture?: number } = {}) {
  const pacing = new ScriptedPacing();
  const w = await createYouTubeSubscriptionWorld(resources, {
    pacing: [pacing],
    capture: options.capture ?? 4,
    maxAttempts: options.maxAttempts ?? 1,
    retryDelaysMs: [5 * MINUTE],
    timers: stoppedTimers,
  });
  const status = async (id: string) => (await w.channels.listSubscriptions()).find((subscription) => subscription.id === id)!.checkStatus;
  return { ...w, pacing, status };
}

describe('live subscription status from JobManager (N75-T5)', () => {
  it('shows downloading progress while collecting, and updates document count and lastCollectedAt on completion', async () => {
    const w = await createStatusWorld();
    const alpha = w.source.addChannel('alpha');
    const videos = w.source.publish(alpha, 'a', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await waitForJobSettled(w.jobs, (await w.channels.add('@alpha')).job.id);
    await w.source.holds.count(3);
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({
      id: alpha,
      status: 'collecting',
      activeJob: { done: 0, total: 3 },
      checkStatus: { state: 'downloading', done: 0, total: 3 },
      documentCount: 0,
      lastCollectedAt: null,
    });

    w.source.release(videos[0]!);
    await eventually(async () => expect(await w.status(alpha)).toEqual({ state: 'downloading', done: 1, total: 3 }));
    w.source.release(videos[1]!);
    w.source.release(videos[2]!);
    await waitForJobSettled(w.jobs, createdSubscription(added).followUpJobId);
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({
      status: 'tracking',
      activeJob: null,
      checkStatus: { state: 'scheduled' },
      documentCount: 3,
      lastCollectedAt: w.clock.now.toISOString(),
    });
  });

  it('shows queued behind another subscription and checking once discovery starts', async () => {
    const w = await createStatusWorld();
    const alpha = w.source.addChannel('alpha');
    const beta = w.source.addChannel('beta');
    await w.subscribe('alpha');
    await w.subscribe('beta');
    const release = w.holdDiscovery();
    const submissions = await w.channels.startRun({ trigger: 'manual' });
    await eventually(() => expect(w.source.listingRequests.at(-1)?.channelId).toBe(alpha));

    expect(await w.status(alpha)).toEqual({ state: 'checking' });
    expect(await w.status(beta)).toEqual({ state: 'queued' });
    release();
    await Promise.all(submissions.map(({ job }) => waitForJobSettled(w.jobs, job.id)));
  });

  it('shows queued while a YouTube cooldown holds a check that has not started', async () => {
    const w = await createStatusWorld();
    const alpha = w.source.addChannel('alpha');
    await w.subscribe('alpha');
    w.pacing.limit(new Date(w.clock.now.getTime() + 10 * MINUTE).toISOString());
    await w.channels.startRun({ trigger: 'manual', subscriptionIds: [alpha] });

    expect(await w.status(alpha)).toEqual({ state: 'queued' });
  });

  it('shows retrying when every remaining video is waiting for retry', async () => {
    const w = await createStatusWorld({ maxAttempts: 2 });
    const alpha = w.source.addChannel('alpha');
    const [failing, fine] = w.source.publish(alpha, 'a', w.clock.now, [1, 2]);
    w.source.failures.set(failing!, new CollectorError('network_error', '無法連線到 YouTube。'));
    const added = await waitForJobSettled(w.jobs, (await w.channels.add('@alpha')).job.id);
    const check = createdSubscription(added).followUpJobId;
    await eventually(() => expect(w.jobs.get(check).items?.find((item) => item.sourceId === fine)?.state).toBe('completed'));
    await eventually(() => expect(w.jobs.get(check).items?.find((item) => item.sourceId === failing)?.retry?.nextAttemptAt).toBeTruthy());

    const retry = w.jobs.get(check).items!.find((item) => item.sourceId === failing)!.retry!;
    expect(await w.status(alpha)).toEqual({
      state: 'retrying',
      at: retry.nextAttemptAt,
      cause: { reason: 'failed', error: retry.lastError, attempt: 2, maxAttempts: 2 },
    });
  });

  it('never drops back to queued for a started check waiting on another subscription capture slot (#108)', async () => {
    const w = await createStatusWorld({ capture: 1 });
    const alpha = w.source.addChannel('alpha');
    const beta = w.source.addChannel('beta');
    const alphaVideos = w.source.publish(alpha, 'a', w.clock.now, [1, 2]);
    const betaVideos = w.source.publish(beta, 'b', w.clock.now, [1]);
    w.source.holdCaptures = true;
    const first = await waitForJobSettled(w.jobs, (await w.channels.add('@alpha')).job.id);
    const second = await waitForJobSettled(w.jobs, (await w.channels.add('@beta')).job.id);
    const betaCheck = createdSubscription(second).followUpJobId;
    await eventually(() => expect(w.jobs.get(betaCheck).items).toHaveLength(1));
    expect(w.source.holds.running()).toEqual([alphaVideos[0]]);

    expect((await w.status(beta)).state).not.toBe('queued');
    const overview = await w.jobs.overview();
    expect(overview.running.map((entry) => entry.jobId)).toContain(betaCheck);
    expect(overview.queued.map((entry) => entry.jobId)).not.toContain(betaCheck);

    w.source.release(alphaVideos[0]!);
    await w.source.holds.reach([alphaVideos[1]!]);
    expect((await w.status(beta)).state).not.toBe('queued');
    w.source.release(alphaVideos[1]!);
    await w.source.holds.reach([betaVideos[0]!]);
    w.source.release(betaVideos[0]!);
    await waitForJobSettled(w.jobs, createdSubscription(first).followUpJobId);
    await waitForJobSettled(w.jobs, betaCheck);
  });

  it('keeps the previous error across a later interrupted job and clears lastError while paused', async () => {
    const w = await createStatusWorld();
    const id = w.source.addChannel('alpha');
    await w.subscribe('alpha');

    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube。');
    await waitForJobSettled(w.jobs, (await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] }))[0]!.job.id);

    const release = await w.jobs.hold();
    const [interrupted] = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] });
    await w.jobs.close('服務停止時工作尚未完成。', 'shutdown');
    release();
    expect(w.jobs.get(interrupted!.job.id)).toMatchObject({ state: 'interrupted', error: { code: 'interrupted' } });
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({ status: 'error', lastError: { code: 'network_error' } });

    await w.channels.setEnabled(id, false);
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({ status: 'paused', lastError: null });
  });
});
