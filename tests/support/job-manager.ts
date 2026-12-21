import type { JobView, SubscriptionJobResult } from '../../src/shared/jobs/job-types.js';

export {
  assembleJobManager as createJobManager,
  type AssembledJobManagerOptions,
} from '../../src/app/runtime/job-executors.js';

/** Narrows a settled subscription-add job's result to its `created` branch. */
export function createdSubscription(job: Pick<JobView, 'result'>): Extract<SubscriptionJobResult, { outcome: 'created' }> {
  if (job.result?.kind !== 'add' || job.result.outcome !== 'created') {
    throw new Error(`Expected created subscription result, got ${JSON.stringify(job.result)}`);
  }
  return job.result;
}
