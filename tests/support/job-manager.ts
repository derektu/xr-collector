import {
  assembleJobManager,
  type AssembledJobManagerOptions,
} from '../../src/app/runtime/job-executors.js';
import type { Connectivity, JobManager } from '../../src/domain/jobs/index.js';
import { CollectionPause } from '../../src/shared/jobs/collection-pause.js';
import type { JobView, SubscriptionJobResult } from '../../src/shared/jobs/job-types.js';
import { linkJobChanges } from './job-harness.js';

export type { AssembledJobManagerOptions };

/** A connectivity probe stub that always reports online. */
export const ONLINE_CONNECTIVITY: Pick<Connectivity, 'confirm'> = {
  confirm: async () => 'online',
};

export type TestJobManagerOptions = Omit<AssembledJobManagerOptions, 'pause' | 'connectivity'>
  & Partial<Pick<AssembledJobManagerOptions, 'pause' | 'connectivity'>>;

/** Assembles a `JobManager` for tests and links its store's change notifications for `waitForJobSettled`. */
export function createJobManager(options: TestJobManagerOptions): JobManager {
  const manager = assembleJobManager({
    ...options,
    pause: options.pause ?? new CollectionPause(),
    connectivity: options.connectivity ?? ONLINE_CONNECTIVITY,
  });
  linkJobChanges(manager, options.store);
  return manager;
}

/** Narrows a settled subscription-add job's result to its `created` branch. */
export function createdSubscription(job: Pick<JobView, 'result'>): Extract<SubscriptionJobResult, { outcome: 'created' }> {
  if (job.result?.kind !== 'add' || job.result.outcome !== 'created') {
    throw new Error(`Expected created subscription result, got ${JSON.stringify(job.result)}`);
  }
  return job.result;
}
