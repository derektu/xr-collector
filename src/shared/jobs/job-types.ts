import type { DocumentSourceType, DocumentStatus } from '../documents/document-types.js';
import type { SubscriptionSettings } from '../subscriptions/subscription-types.js';

export type RetryCause =
  | { reason: 'rate_limited' }
  | { reason: 'failed'; error: JobError; attempt: number; maxAttempts: number };

export type WorkStatus =
  | { state: 'queued' }
  | { state: 'checking' }
  | { state: 'downloading' }
  | { state: 'retrying'; at: string; cause: RetryCause };

export type CheckJobTrigger = 'subscribe' | 'resume' | 'scheduled' | 'manual';

export interface CheckJobScope {
  trigger: CheckJobTrigger;
}

export type JobKind = string;

export type JobRole = 'item' | 'check' | 'add';

export type JobState = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';

export type JobPhase = 'resolve' | 'discover' | 'capture' | 'save' | 'index';

/** `empty`: a check whose discovery found nothing to collect. */
export type JobOutcome = 'created' | 'existing' | 'partial' | 'failed' | 'empty' | 'skipped';

export type SkipReason = 'out_of_range' | 'subscription_paused' | 'subscription_removed' | 'deleted';

export interface JobError {
  code: string;
  message: string;
}

export interface JobRetry {
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastError: JobError;
}

export interface JobWait {
  reason: 'rate_limited';
  until: string;
}

export interface JobRecovery {
  resumedCount: number;
  uncleanStops: number;
  lastInterruptedAt: string;
  lastResumedAt: string | null;
  lastStop: JobStopKind;
}

export type JobStopKind = 'shutdown' | 'crash' | 'vault_switch';

export type JobCheckpoint =
  | { kind: 'item'; savedDocumentId: string }
  | { kind: 'add'; settings: SubscriptionSettings; target: { id: string; title: string; url: string } | null };

interface JobItemBase {
  sourceId: string;
  title: string;
  url: string;
  jobId: string | null;
  state: JobState;
  error: JobError | null;
  retry: JobRetry | null;
  wait: JobWait | null;
}

export type JobItem =
  | (JobItemBase & { outcome: 'created' | 'existing' | null })
  | (JobItemBase & { outcome: 'skipped'; skipReason: SkipReason });

export interface JobProgress {
  total: number;
  done: number;
  created: number;
  existing: number;
  failed: number;
  skipped: number;
}

export type ItemJobResult =
  | { kind: 'item'; outcome: 'created' | 'existing'; documentId: string; indexed: true }
  | { kind: 'item'; outcome: 'created' | 'existing'; documentId: string; indexed: false; indexMessage: string };

export type SubscriptionJobResult =
  | { kind: 'add'; outcome: 'created'; subscriptionId: string; followUpJobId: string }
  | { kind: 'add'; outcome: 'existing'; subscriptionId: string };

export interface CheckJobResult {
  kind: 'check';
  outcome: 'created' | 'existing' | 'partial' | 'empty';
}

export type CompletedJobResult = ItemJobResult | SubscriptionJobResult | CheckJobResult;

export interface SkippedJobResult {
  kind: 'skipped';
  outcome: 'skipped';
  skipReason: SkipReason;
}

export interface FailedJobResult {
  kind: 'failed';
  outcome: 'failed';
}

export type JobResult =
  | CompletedJobResult
  | SkippedJobResult
  | FailedJobResult;

export interface CollectionJob {
  id: string;
  kind: JobKind;
  state: JobState;
  phase: JobPhase | null;
  vaultPath: string;
  vaultId: string;
  parentId: string | null;
  source: {
    type: DocumentSourceType;
    /** Item key or subscription ID; null until a subscription address has been resolved. */
    id: string | null;
    url: string;
    title: string | null;
    /** Null until a capture reports who published the item. */
    publisher: string | null;
  };
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  progress: JobProgress | null;
  scope: CheckJobScope | null;
  publishedNotBefore: string | null;
  /** On an item job: the status its document is saved with; null on other jobs. */
  documentStatus: DocumentStatus | null;
  items: JobItem[] | null;
  result: JobResult | null;
  error: JobError | null;
  retry: JobRetry | null;
  wait: JobWait | null;
  recovery: JobRecovery | null;
  checkpoint: JobCheckpoint | null;
  retryOf: string | null;
  dismissedAt: string | null;
  retriedBy: string | null;
}

export type JobView = Omit<CollectionJob, 'checkpoint'>;

export interface JobSubmission {
  job: JobView;
  deduplicated: boolean;
}

export interface JobPage {
  jobs: JobView[];
  nextCursor: string | null;
}

interface JobOverviewEntryBase {
  jobId: string;
  type: DocumentSourceType;
  role: JobRole;
  title: string | null;
  url: string;
  publisher: string | null;
}

/** A running or queued job on the jobs board. `publisher` is null for subscription work and until known. */
export interface ActiveJobOverviewEntry extends JobOverviewEntryBase {
  /** Null for work other than a check, and before the check knows its items. */
  progress: { done: number; total: number } | null;
  status: WorkStatus;
}

/** A failed top-level item or subscription request on the jobs board. `publisher` is null for subscription work and until known. */
export interface FailedJobOverviewEntry extends JobOverviewEntryBase {
  error: JobError;
  failedAt: string;
}

export interface JobOverview {
  running: ActiveJobOverviewEntry[];
  queued: ActiveJobOverviewEntry[];
  failed: FailedJobOverviewEntry[];
}

export interface JobSummary {
  active: number;
  completed: number;
  failed: number;
  since: string;
}

/**
 * `cooldown`: the source limited requests and none is sent before `cooldownUntil`; `busy`: a
 * request runs; `waiting`: requests wait for their turn; `idle`: nothing is pending.
 */
export type PacingStatus =
  | {
    state: 'idle' | 'busy' | 'waiting';
    level: number;
    waitRangeMs: { min: number; max: number };
  }
  | {
    state: 'cooldown';
    cooldownUntil: string;
    level: number;
    waitRangeMs: { min: number; max: number };
  };
