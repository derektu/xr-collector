import type { JobView } from '../../../shared/jobs/job-types.js';
import { isActiveJobState } from '../../../shared/jobs/job-values.js';
import { isRecord } from '../../../shared/lib/records.js';

interface SentJob { id: string; kind: string }

export interface SubscriptionRequests {
  sent(response: unknown, isSubscription: (kind: string) => boolean): void;
  activeListRead(active: readonly Pick<JobView, 'id'>[], getJob: (id: string) => Promise<JobView>, failed: (job: JobView) => void): Promise<void>;
}

function sentJob(response: unknown): SentJob | null {
  if (!isRecord(response) || !isRecord(response.job)) return null;
  const { id, kind } = response.job;
  return typeof id === 'string' && typeof kind === 'string' ? { id, kind } : null;
}

export function trackSubscriptionRequests(): SubscriptionRequests {
  const pending = new Set<string>();
  return {
    sent(response, isSubscription) {
      const job = sentJob(response);
      if (job && isSubscription(job.kind)) pending.add(job.id);
    },
    async activeListRead(active, getJob, failed) {
      const current = new Set(active.map((job) => job.id));
      const left = [...pending].filter((id) => !current.has(id));
      for (const id of left) pending.delete(id);
      await Promise.all(left.map((id) => getJob(id).then((job) => {
        if (isActiveJobState(job.state)) pending.add(id);
        else if (job.state === 'failed') failed(job);
      }).catch(() => undefined)));
    },
  };
}
