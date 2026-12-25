import type { BuildInfo, DeviceUpdateStatus } from '../../../shared/api/update-types.js';
import type { ActivityPage, ActivitySummaryPage, ActivityGroupPage, ActivityQuery } from '../../../shared/activity/activity-types.js';
import type { JobOverview, JobPage, JobSubmission, JobView } from '../../../shared/jobs/job-types.js';
import type {
  DocumentContentEdit,
  NewNote,
  DocumentFilter,
  DocumentDeletion,
  DocumentPage,
  DocumentSources,
  DocumentStatus,
  SavedDocument,
  TrashedDocument,
  TrashedDocumentMetadata,
} from '../../../shared/documents/document-types.js';
import type { TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import type {
  ExportCompletedStatus,
  TransferStatus,
  VaultInspection,
  NewVaultCheck,
  PackageDescription,
  VaultSetupRequest,
  ExportSuggestion,
  ImportMode,
  ImportPreview,
  VaultSetupResult,
  VaultSetupStatus,
} from '../../../shared/vault/vault-types.js';
import type { SearchQuery, SearchResponse, SearchStatusReport } from '../../../shared/api/search-types.js';
import type {
  CollectionScheduleView,
  SubscriptionBase,
  SubscriptionSettings,
  SubscriptionDetail,
  SubscriptionList,
} from '../../../shared/subscriptions/subscription-types.js';
import type { RecognitionAction, RecognitionIntent, SourceTypeInfo, UrlRecognition } from '../../../shared/sources/source-info-types.js';
import type {
  LoginStartupStatus,
  AgentConnection,
  ExtensionConnection,
  ExtensionStatus,
  AgentConnectionStatus,
  AgentPortSetting,
} from '../../../shared/api/device-types.js';
import {
  API_ROUTES,
  routePath,
  type ActivityParameters, type ApiRoute, type BodyOf, type FileSubmissionResponse, type PathParams, type QueryOf, type ResponseOf, type SubscriptionKey,
} from '../../../shared/api/api-routes.js';
import type { PageLogEntry } from '../../../shared/log/log-types.js';
import { isRecord } from '../../../shared/lib/records.js';
import { pageOfView } from './activity-view.js';
import { ApiError } from './api-error.js';

async function request(path: string, init?: RequestInit): Promise<unknown> {
  // External: Fastify rejects a request labelled application/json whose body is empty.
  // https://fastify.dev/docs/latest/Reference/Errors/#fst_err_ctp_empty_json_body
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) throw await apiError(response);
  return response.json() as Promise<unknown>;
}

async function apiError(response: Response): Promise<ApiError> {
  const raw: unknown = await response.json().catch(() => ({}));
  const error = isRecord(raw) && isRecord(raw.error) ? raw.error : null;
  const message = error ? error.message : undefined;
  const code = error ? error.code : undefined;
  return new ApiError(
    typeof message === 'string' ? message : `HTTP ${response.status}`,
    typeof code === 'string' ? code : 'unknown_error',
  );
}

type NullableOptionals<T> = { [K in keyof T]: T[K] | (Record<string, never> extends Pick<T, K> ? undefined : never) };

type CallInput<Route extends { path: string }> = { signal?: AbortSignal | undefined }
  & ([PathParams<Route['path']>] extends [never] ? unknown : { params: Record<PathParams<Route['path']>, string> })
  & (undefined extends BodyOf<Route> ? { body?: BodyOf<Route> } : { body: BodyOf<Route> })
  & (undefined extends QueryOf<Route> ? { query?: NullableOptionals<QueryOf<Route>> } : Record<string, never> extends QueryOf<Route> ? { query?: NullableOptionals<QueryOf<Route>> } : { query: NullableOptionals<QueryOf<Route>> });

function call<Route extends ApiRoute<unknown, unknown, unknown> & { path: string }>(
  route: Route, ...[input]: Record<string, never> extends CallInput<Route> ? [CallInput<Route>?] : [CallInput<Route>]
): Promise<ResponseOf<Route>> {
  const given = (input ?? {}) as { signal?: AbortSignal; params?: Record<string, string>; body?: unknown; query?: Record<string, unknown> };
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(given.query ?? {})) if (value !== undefined) parameters.set(key, String(value));
  const path = given.params ? routePath(route, given.params) : route.path;
  return request(parameters.size > 0 ? `${path}?${parameters.toString()}` : path, {
    method: route.method,
    ...(given.body !== undefined ? { body: JSON.stringify(given.body) } : {}),
    ...(given.signal ? { signal: given.signal } : {}),
  }) as Promise<ResponseOf<Route>>;
}

export const api = {
  async updateStatus(signal?: AbortSignal): Promise<DeviceUpdateStatus> {
    return (await call(API_ROUTES.update, { signal })).update;
  },
  async checkForUpdate(signal?: AbortSignal): Promise<DeviceUpdateStatus> {
    return (await call(API_ROUTES.checkUpdate, { signal })).update;
  },
  async downloadUpdate(version: string, signal?: AbortSignal): Promise<DeviceUpdateStatus> {
    return (await call(API_ROUTES.downloadUpdate, { body: { version }, signal })).update;
  },
  async applyUpdate(version: string, signal?: AbortSignal): Promise<DeviceUpdateStatus> {
    return (await call(API_ROUTES.applyUpdate, { body: { version }, signal })).update;
  },
  async cancelUpdate(signal?: AbortSignal): Promise<DeviceUpdateStatus> {
    return (await call(API_ROUTES.cancelUpdate, { signal })).update;
  },
  async buildInfo(signal?: AbortSignal): Promise<BuildInfo> {
    return (await call(API_ROUTES.buildInfo, { signal })).buildInfo;
  },
  async writePageLog(entry: PageLogEntry): Promise<void> {
    await call(API_ROUTES.writePageLog, { body: entry });
  },

  async getLoginStartup(signal?: AbortSignal): Promise<LoginStartupStatus> {
    return (await call(API_ROUTES.loginStartup, { signal })).loginStartup;
  },

  async setLoginStartup(enabled: boolean, signal?: AbortSignal): Promise<LoginStartupStatus> {
    return (await call(API_ROUTES.setLoginStartup, { body: { enabled }, signal })).loginStartup;
  },

  async getVaultSetup(signal?: AbortSignal): Promise<VaultSetupStatus> {
    return (await call(API_ROUTES.vaultSetup, { signal })).vault;
  },

  async inspectVault(path: string): Promise<VaultInspection> {
    return (await call(API_ROUTES.inspectVault, { body: { path } })).inspection;
  },

  setupVault(setup: VaultSetupRequest): Promise<VaultSetupResult> {
    return call(API_ROUTES.setupVault, { body: setup });
  },

  async checkNewVault(location: string, name: string, signal?: AbortSignal): Promise<NewVaultCheck> {
    return (await call(API_ROUTES.checkNewVault, { body: { location, name }, signal })).check;
  },

  async describePackage(path: string): Promise<PackageDescription> {
    return (await call(API_ROUTES.describePackage, { body: { path } })).package;
  },

  async getAgentConnectionStatus(signal?: AbortSignal): Promise<AgentConnectionStatus> {
    return (await call(API_ROUTES.agent, { signal })).agent;
  },
  async agentConnection(): Promise<AgentConnection> {
    return (await call(API_ROUTES.agentConnection)).connection;
  },
  async setAgentPort(port: AgentPortSetting): Promise<AgentConnectionStatus> {
    return (await call(API_ROUTES.setAgentPort, { body: port })).agent;
  },
  async resetAgentKey(): Promise<AgentConnection> {
    return (await call(API_ROUTES.resetAgentKey)).connection;
  },
  async downloadAgentSkill(): Promise<Blob> {
    const response = await fetch(API_ROUTES.agentSkill.path);
    if (!response.ok) throw await apiError(response);
    return response.blob();
  },
  async extensionStatus(signal?: AbortSignal): Promise<ExtensionStatus> {
    return (await call(API_ROUTES.extension, { signal })).extension;
  },
  async extensionConnection(): Promise<ExtensionConnection> {
    return (await call(API_ROUTES.extensionConnection)).connection;
  },
  async resetExtensionKey(): Promise<ExtensionStatus> {
    return (await call(API_ROUTES.resetExtensionKey)).extension;
  },
  async getSchedule(signal?: AbortSignal): Promise<CollectionScheduleView> {
    return (await call(API_ROUTES.schedule, { signal })).schedule;
  },

  async setAutoCollection(enabled: boolean): Promise<CollectionScheduleView> {
    return (await call(API_ROUTES.setSchedule, { body: { enabled } })).schedule;
  },

  async updateSubscriptionSettings(type: string, id: string, settings: Partial<SubscriptionSettings>): Promise<SubscriptionBase> {
    return (await call(API_ROUTES.updateSubscription, { params: { type, id }, body: { settings } })).subscription;
  },

  applySubscriptionSettings(type: string, id: string): Promise<{ updated: number; paused: number }> {
    return call(API_ROUTES.applySubscriptionSettings, { params: { type, id } });
  },

  async setSubscriptionEnabled(type: string, id: string, enabled: boolean): Promise<{ subscription: SubscriptionBase; submission: JobSubmission | null }> {
    return call(API_ROUTES.updateSubscription, { params: { type, id }, body: { enabled } });
  },

  async removeSubscription(type: string, id: string, documents: 'keep' | 'delete' = 'keep'): Promise<{ documentsKept: number; documentsDeleted: number; documentsFailed: number }> {
    return call(API_ROUTES.removeSubscription, { params: { type, id }, query: { documents } });
  },

  async checkAllSubscriptions(): Promise<JobSubmission[]> {
    return (await call(API_ROUTES.checkSubscriptions)).submissions;
  },

  async checkSubscriptions(subscriptions: SubscriptionKey[]): Promise<JobSubmission[]> {
    return (await call(API_ROUTES.checkSubscriptions, { body: { subscriptions } })).submissions;
  },

  listJobs(query: { state?: 'active' | 'all'; limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<JobPage> {
    return call(API_ROUTES.jobs, { query: { state: query.state || undefined, limit: query.limit || undefined, cursor: query.cursor || undefined }, signal });
  },

  async getJob(id: string, signal?: AbortSignal): Promise<JobView> {
    return (await call(API_ROUTES.job, { params: { id }, signal })).job;
  },

  retryJob(id: string): Promise<JobSubmission> {
    return call(API_ROUTES.retryJob, { params: { id } });
  },

  async jobOverview(signal?: AbortSignal): Promise<JobOverview> {
    return (await call(API_ROUTES.jobOverview, { signal })).overview;
  },

  async dismissJob(id: string): Promise<JobView> {
    return (await call(API_ROUTES.dismissJob, { params: { id } })).job;
  },

  async activity(query: ActivityQuery, signal?: AbortSignal): Promise<ActivityPage> {
    return pageOfView(await call(API_ROUTES.activity, { query: { ...activityParameters(query), jobId: query.jobId || undefined, view: query.view || undefined }, signal }), 'raw');
  },

  async activitySummary(query: ActivityQuery, signal?: AbortSignal): Promise<ActivitySummaryPage> {
    return pageOfView(await call(API_ROUTES.activity, { query: { ...activityParameters(query), view: 'summary' }, signal }), 'summary');
  },

  activityGroup(groupId: string, query: { limit?: number; cursor?: string; severity?: ActivityQuery['severity'] } = {}, signal?: AbortSignal): Promise<ActivityGroupPage> {
    return call(API_ROUTES.activityGroup, {
      params: { groupId },
      query: { limit: query.limit || undefined, cursor: query.cursor || undefined, severity: query.severity?.join(',') },
      signal,
    });
  },

  listDocuments(query: DocumentFilter & { offset: number; limit: number }, signal?: AbortSignal): Promise<DocumentPage> {
    return call(API_ROUTES.documents, { query: { ...filterParameters(query), offset: query.offset, limit: query.limit }, signal });
  },

  async documentSources(signal?: AbortSignal): Promise<DocumentSources> {
    return (await call(API_ROUTES.documentSources, { signal })).sources;
  },

  async readDocument(id: string, signal?: AbortSignal): Promise<SavedDocument> {
    return (await call(API_ROUTES.document, { params: { id }, signal })).document;
  },

  async createNote(note: NewNote): Promise<SavedDocument> {
    return (await call(API_ROUTES.createNote, { body: note })).document;
  },
  async updateDocument(id: string, edit: DocumentContentEdit): Promise<SavedDocument> {
    return (await call(API_ROUTES.updateDocument, { params: { id }, body: edit })).document;
  },
  async setDocumentStatus(id: string, status: DocumentStatus, revision: string): Promise<SavedDocument> {
    return (await call(API_ROUTES.setDocumentStatus, { params: { id }, body: { status, revision } })).document;
  },

  deleteDocument(id: string): Promise<DocumentDeletion> {
    return call(API_ROUTES.deleteDocument, { params: { id } });
  },

  async listTrash(signal?: AbortSignal): Promise<TrashedDocumentMetadata[]> {
    return (await call(API_ROUTES.trash, { signal })).documents;
  },

  async readTrashed(id: string, signal?: AbortSignal): Promise<TrashedDocument> {
    return (await call(API_ROUTES.trashedDocument, { params: { id }, signal })).document;
  },

  async restoreDocument(id: string): Promise<SavedDocument> {
    return (await call(API_ROUTES.restoreDocument, { params: { id } })).document;
  },

  async purgeDocument(id: string): Promise<void> {
    await call(API_ROUTES.purgeDocument, { params: { id } });
  },

  async emptyTrash(): Promise<number> {
    return (await call(API_ROUTES.emptyTrash)).purged;
  },

  async trashRetention(signal?: AbortSignal): Promise<TrashRetentionDays> {
    return (await call(API_ROUTES.trashRetention, { signal })).retentionDays;
  },

  async setTrashRetention(retentionDays: TrashRetentionDays): Promise<TrashRetentionDays> {
    return (await call(API_ROUTES.setTrashRetention, { body: { retentionDays } })).retentionDays;
  },

  async uploadFile(file: File, status: DocumentStatus, signal?: AbortSignal): Promise<FileSubmissionResponse> {
    const parameters = new URLSearchParams({ fileName: file.name, status });
    const response = await fetch(`${API_ROUTES.submitFile.path}?${parameters.toString()}`, {
      method: API_ROUTES.submitFile.method,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw await apiError(response);
    return response.json() as Promise<FileSubmissionResponse>;
  },

  collect(url: string): Promise<JobSubmission> {
    return call(API_ROUTES.collectItem, { body: { url } });
  },

  searchDocuments(query: SearchQuery, signal?: AbortSignal): Promise<SearchResponse> {
    return call(API_ROUTES.search, { query: {
      ...filterParameters(query), q: query.query, publishedFrom: query.publishedFrom || undefined, publishedTo: query.publishedTo || undefined,
      offset: query.offset, limit: query.limit,
    }, signal });
  },

  async sourceTypes(signal?: AbortSignal): Promise<SourceTypeInfo[]> {
    return (await call(API_ROUTES.sourceTypes, { signal })).sourceTypes;
  },

  async recognizeUrl(url: string, intent: RecognitionIntent, signal?: AbortSignal): Promise<UrlRecognition> {
    return (await call(API_ROUTES.recognizeUrl, { body: { url, intent }, signal })).recognition;
  },

  performAction(action: RecognitionAction): Promise<unknown> {
    return request(action.request.path, { method: action.request.method, body: JSON.stringify(action.request.body) });
  },

  listSubscriptions(signal?: AbortSignal): Promise<SubscriptionList> {
    return call(API_ROUTES.subscriptions, { signal });
  },

  subscriptionDetail(type: string, id: string, signal?: AbortSignal): Promise<SubscriptionDetail> {
    return call(API_ROUTES.subscription, { params: { type, id }, signal });
  },

  async getSearchStatus(signal?: AbortSignal): Promise<SearchStatusReport> {
    return (await call(API_ROUTES.searchStatus, { signal })).status;
  },

  async rebuildSearch(): Promise<SearchStatusReport> {
    return (await call(API_ROUTES.rebuildSearch)).status;
  },

  vaultTransferStatus(signal?: AbortSignal): Promise<TransferStatus> {
    return call(API_ROUTES.vaultStatus, { signal });
  },

  exportSuggestion(signal?: AbortSignal): Promise<ExportSuggestion> {
    return call(API_ROUTES.exportSuggestion, { signal });
  },

  exportVault(path: string, overwrite: boolean): Promise<ExportCompletedStatus> {
    return call(API_ROUTES.exportVault, { body: { path, overwrite } });
  },

  previewImport(path: string): Promise<ImportPreview> {
    return call(API_ROUTES.previewImport, { body: { path } });
  },

  applyImport(id: string, mode: ImportMode): Promise<TransferStatus> {
    return call(API_ROUTES.applyImport, { body: { id, mode } });
  },

  async cancelImport(id: string): Promise<void> {
    await call(API_ROUTES.cancelImport, { body: { id } });
  },

  openOtherVault(path: string): Promise<TransferStatus> {
    return call(API_ROUTES.openVault, { body: { path } });
  },

  createVault(location: string, name: string): Promise<TransferStatus> {
    return call(API_ROUTES.createVault, { body: { location, name } });
  },

};

function filterParameters(filter: DocumentFilter): { sourceType: string | undefined; publisherId: string | undefined; status: DocumentStatus | undefined } {
  return { sourceType: filter.sourceType || undefined, publisherId: filter.publisherId || undefined, status: filter.status || undefined };
}

function activityParameters(query: ActivityQuery): NullableOptionals<ActivityParameters> {
  return {
    severity: query.severity?.join(','), eventType: query.eventType?.join(','),
    subscriptionId: query.subscriptionId || undefined, sourceType: query.sourceType || undefined, since: query.since || undefined,
    until: query.until || undefined, cursor: query.cursor || undefined, limit: query.limit || undefined,
  };
}
