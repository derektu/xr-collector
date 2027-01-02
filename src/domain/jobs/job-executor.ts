import type { DocumentSourceType, DocumentStatus } from '../../shared/documents/document-types.js';
import type { RoleJob } from '../../shared/jobs/job-role.js';
import type {
  CheckJobScope,
  CollectionJob,
  CompletedJobResult,
  JobCheckpoint,
  JobItem,
  JobPhase,
  JobSubmission,
  SkipReason,
} from '../../shared/jobs/job-types.js';
import type { FailureClass } from '../../shared/sources/source-contract.js';
import type { JobEventEntry } from './job-activity.js';

export type JobLane = 'discovery' | 'capture';

export interface JobSourceInput {
  id: string | null;
  url: string;
  title: string | null;
  publisher?: string;
}

export interface ChildJobRequest {
  kind: string;
  source: JobSourceInput & { type: DocumentSourceType };
  documentStatus?: DocumentStatus;
  publishedNotBefore?: string;
  scope?: CheckJobScope;
  checkpoint?: JobCheckpoint;
}

export type JobExecutionResult =
  | { kind: 'completed'; result: CompletedJobResult }
  | { kind: 'skipped'; reason: SkipReason }
  | { kind: 'waiting_children'; items: JobItem[] };

export interface JobExecutionContext {
  /** Aborts when waiting steps yield to a hold, pause, or shutdown. */
  readonly signal: AbortSignal;
  /** Aborts only when the runner is closing for shutdown. */
  readonly shutdownSignal: AbortSignal;
  readonly parent: CollectionJob | undefined;
  /** The phase recorded on the job before this run started; null on a fresh or restarted discovery job. */
  readonly previousPhase: JobPhase | null;
  setPhase(phase: JobPhase): void;
  updateSource(patch: Partial<CollectionJob['source']>): void;
  setCheckpoint(checkpoint: JobCheckpoint): void;
  flush(): Promise<void>;
  emitEvent(entry: JobEventEntry): void;
  stopReason(): SkipReason | undefined;
  enqueueChildren(requests: readonly ChildJobRequest[], phase?: JobPhase): JobItem[];
  now(): Date;
}

export interface EnqueueJobRequest {
  kind: string;
  type: DocumentSourceType;
  source: JobSourceInput;
  parentId: string | null;
  scope?: CheckJobScope;
  publishedNotBefore?: string;
  documentStatus?: DocumentStatus;
  checkpoint?: JobCheckpoint;
  retryOf?: string;
}

export interface JobExecutor {
  readonly lane: JobLane;
  /** Phase recorded when the job starts executing; defaults to `capture` on the capture lane and `discover` on the discovery lane. */
  readonly initialPhase?: JobPhase;
  /** Deduplication key for jobs of this kind; defaults to `jobKey(sources, job)`. */
  dedupeKey?(job: RoleJob): string;
  execute(job: CollectionJob, context: JobExecutionContext): Promise<JobExecutionResult>;
  classifyFailure(job: CollectionJob, error: { code: string }): FailureClass;
  skipOnResume?(job: CollectionJob): Promise<SkipReason | null>;
  retry?(
    job: CollectionJob,
    enqueue: (request: EnqueueJobRequest) => JobSubmission,
    onCommitted: (callback: () => Promise<void> | void) => void,
  ): Promise<JobSubmission> | JobSubmission;
}
