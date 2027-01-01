import type { PauseReason } from '../jobs/collection-pause.js';
import type { DocumentSourceType } from '../documents/document-types.js';
import type { ACTIVITY_CHECK_RESULTS, EVENT_SEVERITIES, EventType } from './event-catalog.js';
import type { CheckJobTrigger, JobOutcome, JobPhase, JobRole, JobStopKind, SkipReason } from '../jobs/job-types.js';

export type EventSeverity = (typeof EVENT_SEVERITIES)[number];

/** How a subscription check ended for activity summaries and grouping. */
export type ActivityCheckResult = (typeof ACTIVITY_CHECK_RESULTS)[number];

/** Fields shared by all activity events, before severity, Vault/job scope, and persisted identity are attached. */
export interface EventPayload {
  eventType: EventType;
  message: string;
  phase?: JobPhase;
  outcome?: JobOutcome;
  skipReason?: SkipReason;
  errorCode?: string;
  /**
   * Diagnostic output, such as the end of an external tool's stderr, or the value an event
   * sets, such as the new status of `document.status_changed`.
   */
  detail?: string;
  /** The failed attempt a retry event follows. */
  attempt?: number;
  nextAttemptAt?: string;
  /** `<pacing group>.rate_limited` and `job.deferred`: when the group's requests continue. */
  until?: string;
  /** `<pacing group>.rate_limited`: consecutive limits so far. */
  level?: number;
  /** `job.resumed`: how the job stopped. */
  stopReason?: JobStopKind;
  documentId?: string;
  sourceType?: DocumentSourceType;
  /** Item key or subscription ID the event concerns. */
  sourceId?: string;
  sourceTitle?: string;
  /** `message` already names the source that `sourceTitle` holds. */
  namesSource?: true;
  /** `job.completed` of an item: false when the document was stored but the search index was not updated. */
  indexed?: false;
  jobRole?: JobRole;
  subscriptionId?: string;
  parentJobId?: string;
  trigger?: CheckJobTrigger;
  retryOf?: string;
  /** `collection.paused` and `collection.resumed`: the reason that came into force or lifted. */
  pauseReason?: PauseReason;
  /** Set on `job.completed` and `job.failed` of a subscription check. */
  check?: {
    trigger: CheckJobTrigger;
    result: ActivityCheckResult;
    created: number;
    existing: number;
    failed: number;
    skipped: number;
  };
}

/** An event of one Vault that belongs to no job, as its emitter gives it; the Vault's recorder adds the Vault. */
export interface VaultEvent extends EventPayload {
  severity?: EventSeverity;
}

/** An event of the device itself that belongs to no Vault or job; a missing `severity` uses the catalog default. */
export interface DeviceEvent {
  eventType: EventType;
  message: string;
  severity?: EventSeverity;
  errorCode?: string;
}

/**
 * An event as its emitter gives it. The activity log assigns `eventId` and `timestamp`; a missing
 * `severity` is the catalog's default for the kind.
 */
export interface NewJobEvent extends EventPayload {
  severity?: EventSeverity;
  /** Null for events that belong to no Vault. */
  vaultPath: string | null;
  /** ID of the Vault the event belongs to; an event without it belongs by `vaultPath`. */
  vaultId?: string;
  jobId: string | null;
}

export interface JobEvent extends NewJobEvent {
  eventId: string;
  timestamp: string;
  severity: EventSeverity;
}

export interface EventRecorder {
  event(entry: NewJobEvent): void;
}

/** Records an event of the Vault it was made for. */
export type VaultEventRecorder = (event: VaultEvent) => void;

/** Records a device-level event that belongs to no Vault or job. */
export type DeviceEventRecorder = (event: DeviceEvent) => void;

/** Filters of an activity query; every filter given must match. */
export interface ActivityQuery {
  /** Undefined means `raw`. */
  view?: 'raw' | 'summary';
  severity?: EventSeverity[];
  eventType?: string[];
  /** A job's own events, the events of the items it queued and of the job that retries it. */
  jobId?: string;
  subscriptionId?: string;
  sourceType?: DocumentSourceType;
  /** Inclusive lower bound, ISO time. */
  since?: string;
  /** Exclusive upper bound, ISO time. */
  until?: string;
  limit?: number;
  cursor?: string;
}

export interface ActivityCheckSummary {
  kind: 'check';
  groupId: string;
  /** The newest check the row folds in. */
  jobId: string;
  sourceType: DocumentSourceType;
  subscriptionId: string;
  sourceTitle: string | null;
  trigger: CheckJobTrigger;
  result: ActivityCheckResult;
  created: number;
  existing: number;
  failed: number;
  skipped: number;
  count: number;
  firstFinishedAt: string;
  lastFinishedAt: string;
  severity: EventSeverity;
  errorCode: string | null;
  message: string;
}

export type ActivitySummaryEntry = { kind: 'event'; event: JobEvent } | ActivityCheckSummary;

export interface ActivitySummaryPage {
  view: 'summary';
  entries: ActivitySummaryEntry[];
  nextCursor: string | null;
  retentionDays: number;
  log: ActivityLogHealth;
}

export interface ActivityCheckDetail {
  jobId: string;
  finishedAt: string;
  result: ActivityCheckResult;
  created: number;
  existing: number;
  failed: number;
  skipped: number;
  errorCode: string | null;
  message: string;
  events: JobEvent[];
}

export interface ActivityGroupPage {
  group: ActivityCheckSummary;
  checks: ActivityCheckDetail[];
  nextCursor: string | null;
  retentionDays: number;
}

export interface ActivityLogHealth {
  /** Events dropped because their write failed. */
  dropped: number;
  lastFailureAt: string | null;
  lastError: string | null;
  /** Unreadable lines found in the log files. */
  skippedLines: number;
}

export interface ActivityPage {
  view: 'raw';
  /** Newest first. */
  events: JobEvent[];
  nextCursor: string | null;
  retentionDays: number;
  log: ActivityLogHealth;
}

/** The device activity log, scoped to the active Vault; readable whatever state the Vault is in. */
export interface ActivityAccess {
  query(query: ActivityQuery): Promise<ActivityPage>;
  summary(query: ActivityQuery): Promise<ActivitySummaryPage>;
  group(groupId: string, limit?: number, cursor?: string, severity?: EventSeverity[]): Promise<ActivityGroupPage>;
  health(): ActivityLogHealth;
}
