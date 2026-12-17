import type { JobSubmission } from '../../shared/jobs/job-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import type { SubscriptionRecord } from '../../shared/subscriptions/subscription-types.js';
import type { StartRunRequest, SubscriptionService } from './subscription-service.js';

export class SubscriptionServices {
  private readonly byType: Map<string, SubscriptionService>;

  constructor(private readonly sources: SourceDeclarations, services: Iterable<SubscriptionService>) {
    this.byType = new Map([...services].map((service) => [service.type, service]));
  }

  of(type: string): SubscriptionService | null {
    return this.byType.get(type) ?? null;
  }

  all(): SubscriptionService[] {
    return [...this.byType.values()];
  }

  async startChecks(listed: ReadonlyArray<{ type: string; id: string }>): Promise<JobSubmission[]> {
    return startChecks(this.sources, (type) => this.of(type), listed);
  }
}

export interface CheckEntry {
  checkable(ids: readonly string[]): Promise<SubscriptionRecord[]>;
  startRun(request: StartRunRequest): Promise<JobSubmission[]>;
}

export async function startChecks(
  sources: SourceDeclarations,
  serviceOf: (type: string) => CheckEntry | null,
  listed: ReadonlyArray<{ type: string; id: string }>,
): Promise<JobSubmission[]> {
  const byType = new Map<string, string[]>();
  for (const { type, id } of listed) byType.set(type, [...byType.get(type) ?? [], id]);
  const runs = await Promise.all([...byType].map(async ([type, ids]) => {
    const service = serviceOf(type);
    if (!service) throw new CollectorError('subscription_not_found', `找不到這個 ${sources.subscriptionKindLabel(type)}訂閱。`);
    await service.checkable(ids);
    return { service, ids };
  }));
  const submissions: JobSubmission[] = [];
  for (const { service, ids } of runs) submissions.push(...await service.startRun({ trigger: 'manual', subscriptionIds: ids }));
  return submissions;
}
