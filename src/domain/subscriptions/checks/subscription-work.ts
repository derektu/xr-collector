import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { INTERRUPTED_REPEATEDLY, isRole, jobView, roleOf, roleView, subscriptionOf } from '../../../shared/jobs/job-role.js';
import type { CollectionJob, JobError, JobSubmission, JobView, SkipReason, WorkStatus } from '../../../shared/jobs/job-types.js';
import { workStatus } from '../../../shared/jobs/work-status.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { FailureClass, ItemDeclaration, ListedItem, SubscriptionTarget } from '../../../shared/sources/source-contract.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import type { SubscriptionRecord } from '../../../shared/subscriptions/subscription-types.js';
import type { JobEventEntry, JobSettlement } from '../../jobs/index.js';

const STOP_REASONS: ReadonlySet<SkipReason> = new Set(['subscription_paused', 'subscription_removed']);
const NOT_SOURCE_FAILURES: ReadonlySet<string> = new Set([INTERRUPTED_REPEATEDLY, 'jobs_write_failed']);

export interface CandidateSelection {
  /** Keys of every candidate, collected or not, newest first. */
  candidates: string[];
  /** Items to collect, newest first. */
  items: ListedItem[];
  /** The start of the range; a capture skips an item whose exact publish time is earlier. */
  publishedNotBefore: string;
}

export interface CheckPlan {
  target: SubscriptionTarget;
  /** The status the documents of the items this check queues are saved with. */
  documentStatus: DocumentStatus;
  /**
   * `listing` yields newest first; read it only as far as the check needs. `hasDocument` is true for
   * an item collected or deleted in the Vault.
   */
  select(listing: AsyncIterable<ListedItem>, hasDocument: (key: string) => Promise<boolean>): Promise<CandidateSelection>;
}

/** Reported once the item jobs the check queued are recorded. */
export interface CheckReport {
  /** Keys of every candidate the listing gave, collected or not. */
  candidates: ReadonlySet<string>;
  collecting: ReadonlySet<string>;
}

/**
 * `counted` is false when the job's own work says nothing about the subscription's listing:
 * a check a pause or removal stopped while its items finished, or a check that gave up after
 * repeated interruptions or job write failures.
 */
export type CheckEnd =
  | { at: string; ok: true; counted: boolean }
  | { at: string; ok: false; error: JobError; failureClass: FailureClass; counted: boolean };

export type SubscribeResult =
  | { subscription: SubscriptionTarget; outcome: 'created'; check: JobSubmission }
  | { subscription: SubscriptionTarget; outcome: 'existing'; check: null };

export interface CheckActivity {
  jobId: string;
  status: WorkStatus;
  done: number;
  total: number;
}

export interface SubscriptionWork {
  check: CheckActivity | null;
  capturing: boolean;
}

export interface SubscriptionRequestWork {
  jobId: string;
  url: string;
  targetId: string | null;
  title: string | null;
  status: WorkStatus;
}

export interface SubscriptionWorkReport {
  subscriptions: Map<string, SubscriptionWork>;
  adds: SubscriptionRequestWork[];
}

export interface UnfinishedWorkContext {
  sources: SourceDeclarations;
  stopped(id: string): boolean;
  live<T extends JobView>(job: T): T;
  parentOf(id: string): CollectionJob | undefined;
}

export function subscriptionNotFound(sources: SourceDeclarations, type: string): CollectorError {
  return new CollectorError('subscription_not_found', `找不到這個 ${sources.subscriptionKindLabel(type)}訂閱。`);
}

export function requireCheckable(
  sources: SourceDeclarations,
  type: string,
  record: SubscriptionRecord | null | undefined,
): SubscriptionRecord {
  if (!record) throw subscriptionNotFound(sources, type);
  if (!record.enabled) throw new CollectorError('subscription_paused', `「${record.title}」已暫停，請先恢復訂閱。`);
  return record;
}

export function subscriptionSubject(
  type: string,
  id: string,
  title: string,
): { sourceType: string; sourceId: string; sourceTitle: string; subscriptionId: string; namesSource: true } {
  return { sourceType: type, sourceId: id, sourceTitle: title, subscriptionId: id, namesSource: true };
}

export function isSourceFailure(error: JobError): boolean {
  return !NOT_SOURCE_FAILURES.has(error.code);
}

export function discoveredEvent(count: number, words: Pick<ItemDeclaration, 'noun' | 'measureWord'>): JobEventEntry {
  return { eventType: 'channel.discovered', message: `發現 ${count} ${words.measureWord}${words.noun}。`, phase: 'discover' };
}

export function checkEndFromSettlement(
  sources: SourceDeclarations,
  settlement: JobSettlement,
  type: string,
): { id: string; end: CheckEnd } | null {
  const { job } = settlement;
  if (job.source.type !== type || roleOf(sources, job) !== 'check' || !job.source.id) return null;
  if (settlement.kind === 'completed') {
    if (settlement.result.outcome === 'skipped' && STOP_REASONS.has(settlement.result.skipReason)) return null;
    return {
      id: job.source.id,
      end: { at: settlement.finishedAt, ok: true, counted: !settlement.stopped },
    };
  }
  return {
    id: job.source.id,
    end: {
      at: settlement.finishedAt,
      ok: false,
      error: settlement.error,
      failureClass: settlement.failureClass,
      counted: !settlement.stopped && isSourceFailure(settlement.error),
    },
  };
}

export function checkJobsBySubscription(sources: SourceDeclarations, stored: readonly CollectionJob[], type: string): Map<string, JobView[]> {
  const bySubscription = new Map<string, JobView[]>();
  for (const job of stored) {
    if (!isRole(sources, job, type, 'check') || !job.source.id) continue;
    const jobs = bySubscription.get(job.source.id) ?? [];
    jobs.push(jobView(job));
    bySubscription.set(job.source.id, jobs);
  }
  return bySubscription;
}

export function subscriptionWork(unfinished: readonly CollectionJob[], type: string, context: UnfinishedWorkContext): SubscriptionWorkReport {
  const { sources } = context;
  const subscriptions = new Map<string, SubscriptionWork>();
  const entry = (id: string): SubscriptionWork => {
    let work = subscriptions.get(id);
    if (!work) subscriptions.set(id, work = { check: null, capturing: false });
    return work;
  };
  for (const job of unfinished) {
    if (!isRole(sources, job, type, 'check') || !job.source.id) continue;
    const work = entry(job.source.id);
    if (!context.stopped(job.id) && !work.check) work.check = checkActivity(sources, context.live(job));
  }
  for (const job of unfinished) {
    if (!isRole(sources, job, type, 'item')) continue;
    const subscriptionId = subscriptionOf(sources, job, context.parentOf);
    if (subscriptionId) entry(subscriptionId).capturing = true;
  }
  const adds = unfinished
    .filter((job) => isRole(sources, job, type, 'add'))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((job): SubscriptionRequestWork => {
      const view = roleView(sources, job);
      const request = view?.role === 'add' ? view : null;
      return {
        jobId: job.id, url: job.source.url,
        targetId: request?.subscriptionId ?? null,
        title: request?.title ?? null,
        status: workStatus(sources, job),
      };
    });
  return { subscriptions, adds };
}

function checkActivity(sources: SourceDeclarations, job: CollectionJob): CheckActivity {
  return {
    jobId: job.id,
    status: workStatus(sources, job),
    done: job.progress?.done ?? 0,
    total: job.progress?.total ?? 0,
  };
}
