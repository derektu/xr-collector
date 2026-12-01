import type { CheckEnd, CheckPlan, CheckReport, SubscribeResult, SubscriptionPort } from '../jobs/index.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import type { FailureClass, SubscriptionTarget } from '../../shared/sources/source-contract.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { JobError, JobSubmission, SkipReason } from '../../shared/jobs/job-types.js';
import type { ItemFailureEntry, SubscriptionRecord, SubscriptionSettings } from '../../shared/subscriptions/subscription-types.js';
import type { StartRunRequest, SubscriptionService } from './subscription-service.js';
import type { FailedItem } from './collection-progress.js';

export class SubscriptionServices implements SubscriptionPort {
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

  planCheck(type: string, id: string, at: Date): Promise<CheckPlan | { stopped: SkipReason }> {
    return this.require(type).planCheck(id, at);
  }

  checked(type: string, id: string, report: CheckReport): Promise<SkipReason | null> {
    return this.require(type).checked(id, report);
  }

  checkEnded(type: string, id: string, end: CheckEnd): Promise<void> {
    return this.require(type).checkEnded(id, end);
  }

  itemCollected(type: string, id: string, key: string): Promise<void> {
    return this.require(type).itemCollected(id, key);
  }

  itemFailed(type: string, id: string, item: FailedItem, error: JobError, failureClass: FailureClass): Promise<ItemFailureEntry | null> {
    return this.require(type).itemFailed(id, item, error, failureClass);
  }

  itemOutOfRange(type: string, id: string, key: string, before: string): Promise<void> {
    return this.require(type).itemOutOfRange(id, key, before);
  }

  subscribe(type: string, target: SubscriptionTarget, settings: SubscriptionSettings): Promise<SubscribeResult> {
    return this.require(type).subscribe(target, settings);
  }

  async stopped(type: string, id: string): Promise<SkipReason | null> {
    return this.of(type)?.stopped(id) ?? 'subscription_removed';
  }

  checkNow(type: string, id: string): Promise<JobSubmission> {
    return this.require(type).checkNow(id);
  }

  private require(type: string): SubscriptionService {
    const service = this.of(type);
    if (!service) throw new Error(`Source type ${type} has no subscription service`);
    return service;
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
