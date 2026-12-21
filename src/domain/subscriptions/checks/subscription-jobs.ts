import type { CollectionJob, CheckJobTrigger, JobSubmission, JobView, SkipReason } from '../../../shared/jobs/job-types.js';
import type { SubscriptionTarget } from '../../../shared/sources/source-contract.js';
import type { SubscriptionRecord, SubscriptionSettings } from '../../../shared/subscriptions/subscription-types.js';
import type { EnqueueJobRequest, JobExecutor, JobSettlingListener } from '../../jobs/index.js';
import type { DispatchTrigger } from '../scheduling/check-times.js';
import type { SubscriptionWorkReport } from './subscription-work.js';

export interface SubscriptionJobHost {
  registerExecutor(kind: string, executor: JobExecutor): void;
  onBeforeSettle(listener: JobSettlingListener): () => void;
  submitJob(request: EnqueueJobRequest): Promise<JobSubmission>;
  stopMatching(predicate: (job: CollectionJob) => boolean, reason: SkipReason, options?: { running?: boolean }): void;
  yieldKey(key: string): void;
  storedJobs(): CollectionJob[];
  unfinishedJobs(): CollectionJob[];
  liveView<T extends JobView>(job: T): T;
  parentOf(id: string): CollectionJob | undefined;
  isStopped(id: string): boolean;
}

export interface SubscriptionCoordinator {
  work(): SubscriptionWorkReport;
  checkJobs(): ReadonlyMap<string, JobView[]>;
  submitAdd(url: string, settings?: SubscriptionSettings): Promise<JobSubmission>;
  submitCheck(subscription: SubscriptionTarget, trigger: CheckJobTrigger, retryOf?: string): Promise<JobSubmission>;
  dispatchChecks(selected: readonly SubscriptionRecord[], trigger: DispatchTrigger): Promise<JobSubmission[]>;
  stopSubscription(id: string, reason: SkipReason): void;
}
