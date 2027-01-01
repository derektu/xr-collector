import {
  assembleJobManager,
  type AssembledJobManagerOptions,
} from '../../src/app/runtime/job-executors.js';
import type { JobManager } from '../../src/domain/jobs/index.js';
import type { JobView, SubscriptionJobResult } from '../../src/shared/jobs/job-types.js';
import { linkJobChanges } from './job-harness.js';

export type { AssembledJobManagerOptions };

/** Assembles a `JobManager` for tests and links its store's change notifications for `waitForJobSettled`. */
export function createJobManager(options: AssembledJobManagerOptions): JobManager {
  const manager = assembleJobManager(options);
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
