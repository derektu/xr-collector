import type { SubscriptionWorkReport } from '../jobs/index.js';
import type { ChannelJobTrigger, JobSubmission, JobView, SkipReason } from '../../shared/jobs/job-types.js';
import type { SubscriptionTarget } from '../../shared/sources/source-contract.js';
import type { SubscriptionSettings } from '../../shared/subscriptions/subscription-types.js';

export interface SubscriptionJobs {
  subscriptionWork(type: string): SubscriptionWorkReport;
  checkJobs(type: string): ReadonlyMap<string, JobView[]>;
  submitSubscriptionAdd(type: string, url: string, settings: SubscriptionSettings): Promise<JobSubmission>;
  submitCheck(type: string, subscription: SubscriptionTarget, trigger: ChannelJobTrigger): Promise<JobSubmission>;
  stopSubscription(type: string, id: string, reason: SkipReason): void;
}
