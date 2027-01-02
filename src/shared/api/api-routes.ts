import { MAX_FILE_BYTES } from '../files/file-limits.js';
import type { ChangeBatch } from './changes.js';
import type { ActivityLogHealth, ActivityGroupPage, ActivityPage, ActivitySummaryPage } from '../activity/activity-types.js';
import type {
  AgentConnection,
  AgentConnectionStatus,
  AgentPortSetting,
  CollectorRuntimeStatus,
  ConnectivityStatus,
  ExtensionCheck,
  ExtensionConnection,
  ExtensionStatus,
  LoginStartupStatus,
  NotificationState,
} from './device-types.js';
import type { BuildInfo, DeviceUpdateStatus, UpdateSelection } from './update-types.js';
import type {
  CollectionScheduleView,
  SubscriptionBase,
  SubscriptionDetail,
  SubscriptionList,
  SubscriptionPreview,
  SubscriptionSettings,
} from '../subscriptions/subscription-types.js';
import type {
  ExportCompletedStatus,
  ExportSuggestion,
  ImportMode,
  ImportPreview,
  NewVaultCheck,
  PackageDescription,
  TransferStatus,
  VaultInspection,
  VaultSetupRequest,
  VaultSetupResult,
  VaultSetupStatus,
} from '../vault/vault-types.js';
import type { JobOverview, JobSubmission, PacingStatus, JobPage, JobSummary, JobView } from '../jobs/job-types.js';
import type {
  DocumentContentEdit, DocumentDeletion, DocumentPage, DocumentPurge, DocumentSources, DocumentStatus, SavedDocument, TrashedDocument, TrashedDocumentMetadata,
} from '../documents/document-types.js';
import type { TrashRetentionDays } from '../documents/trash-retention.js';
import type { SearchResponse, SearchStatusReport } from './search-types.js';
import type { ProvidedPost } from '../sources/post-types.js';
import type { RecognitionIntent, SourceTypeInfo, UrlRecognition } from '../sources/source-info-types.js';
import type { LogPage, PageLogEntry } from '../log/log-types.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * How a route meets the Vault. `device-data` reads or changes state outside the Vault, so it answers
 * before a Vault is ready and during Vault operations; `vault-operation` is an export, import, open or
 * create, which takes the Vault lock as an operation. A route without one answers `vault_not_ready`
 * until a Vault is ready; unless it is a GET, it writes, and a write is refused with `vault_busy`
 * while an operation runs.
 */
export type RouteVaultAccess = 'device-data' | 'vault-operation';

declare const shapes: unique symbol;

export interface ApiRoute<Response = unknown, Body = undefined, Query = undefined> {
  readonly method: HttpMethod;
  /** The path, with `:name` for each path parameter. */
  readonly path: string;
  readonly access?: RouteVaultAccess;
  /** The status of a successful answer; 200 when left out. */
  readonly status?: number;
  /** The largest request body the route accepts, in bytes; the server's default limit when left out. */
  readonly bodyLimit?: number;
  /** The Extension key may call the route; on the Agent listener the Extension key is refused everywhere else. */
  readonly extension?: true;
  readonly [shapes]?: { response: Response; body: Body; query: Query };
}

export type ResponseOf<R> = R extends ApiRoute<infer Response, unknown, unknown> ? Response : never;
export type BodyOf<R> = R extends ApiRoute<unknown, infer Body, unknown> ? Body : never;
export type QueryOf<R> = R extends ApiRoute<unknown, unknown, infer Query> ? Query : never;

export type PathParams<Path extends string> =
  Path extends `${string}:${infer Name}/${infer Rest}` ? Name | PathParams<`/${Rest}`>
    : Path extends `${string}:${infer Name}` ? Name : never;

interface RouteFields<Method extends HttpMethod, Path extends string> {
  method: Method; path: Path; access?: RouteVaultAccess; status?: number; bodyLimit?: number; extension?: true;
}

function json<Response, Body = undefined, Query = undefined>() {
  return <const Method extends HttpMethod, const Path extends string>(fields: RouteFields<Method, Path>)
    : ApiRoute<Response, Body, Query> & { readonly method: Method; readonly path: Path } =>
    Object.freeze({ ...fields });
}

function streamOrFileRoute<const Method extends HttpMethod, const Path extends string>(fields: RouteFields<Method, Path>)
  : ApiRoute<never> & { readonly method: Method; readonly path: Path } {
  return Object.freeze({ ...fields });
}

export interface HealthResponse {
  status: 'ok' | 'unavailable';
  runtime: CollectorRuntimeStatus;
  connectivity: ConnectivityStatus;
  activityLog?: ActivityLogHealth;
}
export interface ChangesQuery { after?: string; wait?: number; kind?: string; id?: string }
export interface ChangesResponse { revision: string; reset: boolean; batches: ChangeBatch[] }
export type PacingGroupStatus = PacingStatus & { group: string; label: string };
export interface EnabledSetting { enabled: boolean }
export interface PathRequest { path: string }
export interface NewVaultRequest { location: string; name: string }
export interface SubscriptionKey { type: string; id: string }
export interface DocumentStatusChange { status: DocumentStatus; revision: string }
/** A note to create; `status` is `draft` when left out. */
export interface NoteRequest { title: string; bodyMarkdown: string; status?: DocumentStatus }
const DOCUMENT_TEXT_LIMIT = 8 * 1024 * 1024;
const PAGE_HTML_LIMIT = 10 * 1024 * 1024;
const FILE_UPLOAD_BODY_LIMIT = MAX_FILE_BYTES + 1024 * 1024;
export type PageDocumentStatus = DocumentStatus;
export interface PageSubmissionRequest { url: string; html: string; title?: string; status?: DocumentStatus }
export type PageSubmissionResponse =
  | { outcome: 'created'; document: SavedDocument; indexed: true }
  | { outcome: 'created'; document: SavedDocument; indexed: false; indexMessage: string }
  | { outcome: 'existing'; document: SavedDocument; indexed: true }
  | { outcome: 'queued'; job: JobView; deduplicated: boolean };
/** A social post a client read from a page; `platform` is the source type it is saved as. */
export interface PostSubmissionRequest extends ProvidedPost { platform: string; status?: DocumentStatus }
export type PostSubmissionResponse = Exclude<PageSubmissionResponse, { outcome: 'queued' }>;
export interface FileUploadQuery { fileName: string; status?: DocumentStatus }
export type FileSubmissionResponse =
  | { outcome: 'created'; document: SavedDocument; indexed: true; warnings?: string[] }
  | { outcome: 'created'; document: SavedDocument; indexed: false; indexMessage: string; warnings?: string[] }
  | { outcome: 'existing'; document: SavedDocument; indexed: true };
export type DocumentOpenResponse =
  | { mode: 'app'; documentId: string }
  | { mode: 'url'; documentId: string; url: string };
export interface UrlRequest { url: string }
/** `status` is the status of a single item's new document, `published` when omitted. */
export interface ItemRequest extends UrlRequest { status?: DocumentStatus }
export interface DocumentQuery { sourceType?: string; publisherId?: string; status?: DocumentStatus; offset?: number; limit?: number }
export interface SearchParameters extends DocumentQuery { q: string; publishedFrom?: string; publishedTo?: string }
export interface JobListQuery { state?: 'active' | 'all'; limit?: number; cursor?: string }
export interface ActivityParameters {
  view?: 'raw' | 'summary'; severity?: string; eventType?: string; jobId?: string; subscriptionId?: string;
  sourceType?: string; since?: string; until?: string; cursor?: string; limit?: number;
}
export interface LogParameters { level?: string; since?: string; until?: string; limit?: number; cursor?: string }
export interface ActivityGroupQuery { limit?: number; cursor?: string; severity?: string }
export interface TrashRetention { retentionDays: TrashRetentionDays }
export interface SubscriptionChange { enabled?: boolean; settings?: Partial<SubscriptionSettings> }
export interface SubscriptionRemoval { removed: true; documentsKept: number; documentsDeleted: number; documentsFailed: number }

export const API_ROUTES = {
  events: streamOrFileRoute({ method: 'GET', path: '/api/events', access: 'device-data' }),
  changes: json<ChangesResponse, undefined, ChangesQuery>()({ method: 'GET', path: '/api/changes', access: 'device-data' }),
  health: json<HealthResponse>()({ method: 'GET', path: '/api/health', access: 'device-data' }),
  pacing: json<{ groups: PacingGroupStatus[] }>()({ method: 'GET', path: '/api/pacing', access: 'device-data' }),
  logs: json<LogPage, undefined, LogParameters>()({ method: 'GET', path: '/api/device/logs', access: 'device-data' }),
  writePageLog: json<Record<string, never>, PageLogEntry>()({ method: 'POST', path: '/api/device/log', access: 'device-data', status: 202 }),

  buildInfo: json<{ buildInfo: BuildInfo }>()({ method: 'GET', path: '/api/device/build-info', access: 'device-data' }),
  notifications: json<{ notifications: NotificationState }>()({ method: 'GET', path: '/api/device/notifications', access: 'device-data' }),
  setNotifications: json<{ notifications: NotificationState }, EnabledSetting>()({ method: 'PUT', path: '/api/device/notifications', access: 'device-data' }),
  update: json<{ update: DeviceUpdateStatus }>()({ method: 'GET', path: '/api/device/updates', access: 'device-data' }),
  checkUpdate: json<{ update: DeviceUpdateStatus }>()({ method: 'POST', path: '/api/device/updates/check', access: 'device-data' }),
  downloadUpdate: json<{ update: DeviceUpdateStatus }, UpdateSelection>()({ method: 'POST', path: '/api/device/updates/download', access: 'device-data' }),
  applyUpdate: json<{ update: DeviceUpdateStatus }, UpdateSelection>()({ method: 'POST', path: '/api/device/updates/apply', access: 'device-data' }),
  cancelUpdate: json<{ update: DeviceUpdateStatus }>()({ method: 'POST', path: '/api/device/updates/cancel', access: 'device-data' }),
  loginStartup: json<{ loginStartup: LoginStartupStatus }>()({ method: 'GET', path: '/api/device/login-startup', access: 'device-data' }),
  setLoginStartup: json<{ loginStartup: LoginStartupStatus }, EnabledSetting>()({ method: 'PUT', path: '/api/device/login-startup', access: 'device-data' }),
  agent: json<{ agent: AgentConnectionStatus }>()({ method: 'GET', path: '/api/device/agent', access: 'device-data' }),
  agentConnection: json<{ connection: AgentConnection }>()({ method: 'GET', path: '/api/device/agent/connection', access: 'device-data' }),
  setAgentPort: json<{ agent: AgentConnectionStatus }, AgentPortSetting>()({ method: 'PUT', path: '/api/device/agent/port', access: 'device-data' }),
  resetAgentKey: json<{ connection: AgentConnection; agent: AgentConnectionStatus }>()({ method: 'POST', path: '/api/device/agent/key/reset', access: 'device-data' }),
  agentSkill: streamOrFileRoute({ method: 'GET', path: '/api/device/agent/skill', access: 'device-data' }),
  extension: json<{ extension: ExtensionStatus }>()({ method: 'GET', path: '/api/device/extension', access: 'device-data' }),
  extensionConnection: json<{ connection: ExtensionConnection }>()({ method: 'GET', path: '/api/device/extension/connection', access: 'device-data' }),
  resetExtensionKey: json<{ connection: ExtensionConnection; extension: ExtensionStatus }>()({ method: 'POST', path: '/api/device/extension/key/reset', access: 'device-data' }),
  extensionCheck: json<ExtensionCheck>()({ method: 'GET', path: '/api/extension/check', access: 'device-data', extension: true }),

  vaultSetup: json<{ vault: VaultSetupStatus }>()({ method: 'GET', path: '/api/vault/setup', access: 'device-data' }),
  setupVault: json<VaultSetupResult, VaultSetupRequest>()({ method: 'POST', path: '/api/vault/setup', access: 'device-data' }),
  inspectVault: json<{ inspection: VaultInspection }, PathRequest>()({ method: 'POST', path: '/api/vault/inspect', access: 'device-data' }),
  checkNewVault: json<{ check: NewVaultCheck }, NewVaultRequest>()({ method: 'POST', path: '/api/vault/new/check', access: 'device-data' }),
  describePackage: json<{ package: PackageDescription }, PathRequest>()({ method: 'POST', path: '/api/vault/package/describe', access: 'device-data' }),
  vaultStatus: json<TransferStatus>()({ method: 'GET', path: '/api/vault/status', access: 'device-data' }),
  exportSuggestion: json<ExportSuggestion>()({ method: 'GET', path: '/api/vault/export/suggestion', access: 'vault-operation' }),
  exportVault: json<ExportCompletedStatus, PathRequest & { overwrite: boolean }>()({ method: 'POST', path: '/api/vault/export', access: 'vault-operation' }),
  previewImport: json<ImportPreview, PathRequest>()({ method: 'POST', path: '/api/vault/import/preview', access: 'vault-operation' }),
  applyImport: json<TransferStatus, { id: string; mode: ImportMode }>()({ method: 'POST', path: '/api/vault/import/apply', access: 'vault-operation', status: 202 }),
  cancelImport: json<{ cancelled: true }, { id: string }>()({ method: 'POST', path: '/api/vault/import/cancel', access: 'vault-operation' }),
  openVault: json<TransferStatus, PathRequest>()({ method: 'POST', path: '/api/vault/open', access: 'vault-operation', status: 202 }),
  createVault: json<TransferStatus, NewVaultRequest>()({ method: 'POST', path: '/api/vault/create', access: 'vault-operation', status: 202 }),

  jobOverview: json<{ overview: JobOverview }>()({ method: 'GET', path: '/api/jobs/overview', access: 'device-data' }),
  schedule: json<{ schedule: CollectionScheduleView }>()({ method: 'GET', path: '/api/schedule' }),
  setSchedule: json<{ schedule: CollectionScheduleView }, EnabledSetting>()({ method: 'PUT', path: '/api/schedule' }),
  checkSubscriptions: json<{ submissions: JobSubmission[] }, { subscriptions: SubscriptionKey[] } | undefined>()({ method: 'POST', path: '/api/subscription-checks', status: 202 }),

  documents: json<DocumentPage, undefined, DocumentQuery>()({ method: 'GET', path: '/api/documents' }),
  documentSources: json<{ sources: DocumentSources }>()({ method: 'GET', path: '/api/documents/sources' }),
  createNote: json<{ document: SavedDocument }, NoteRequest>()({ method: 'POST', path: '/api/documents', status: 201, bodyLimit: DOCUMENT_TEXT_LIMIT }),
  document: json<{ document: SavedDocument }>()({ method: 'GET', path: '/api/documents/:id' }),
  deleteDocument: json<DocumentDeletion>()({ method: 'DELETE', path: '/api/documents/:id' }),
  updateDocument: json<{ document: SavedDocument }, DocumentContentEdit>()({ method: 'PATCH', path: '/api/documents/:id', bodyLimit: DOCUMENT_TEXT_LIMIT }),
  setDocumentStatus: json<{ document: SavedDocument }, DocumentStatusChange>()({ method: 'PUT', path: '/api/documents/:id/status' }),
  openDocument: json<DocumentOpenResponse>()({ method: 'POST', path: '/api/documents/:id/open', extension: true }),
  trash: json<{ documents: TrashedDocumentMetadata[] }>()({ method: 'GET', path: '/api/trash' }),
  trashedDocument: json<{ document: TrashedDocument }>()({ method: 'GET', path: '/api/trash/:id' }),
  restoreDocument: json<{ document: SavedDocument }>()({ method: 'POST', path: '/api/trash/:id/restore' }),
  purgeDocument: json<DocumentPurge>()({ method: 'DELETE', path: '/api/trash/:id' }),
  emptyTrash: json<{ purged: number }>()({ method: 'DELETE', path: '/api/trash' }),
  trashRetention: json<TrashRetention>()({ method: 'GET', path: '/api/trash-retention' }),
  setTrashRetention: json<TrashRetention, TrashRetention>()({ method: 'PUT', path: '/api/trash-retention' }),
  search: json<SearchResponse, undefined, SearchParameters>()({ method: 'GET', path: '/api/search' }),
  searchStatus: json<{ status: SearchStatusReport }>()({ method: 'GET', path: '/api/search/status' }),
  rebuildSearch: json<{ status: SearchStatusReport }>()({ method: 'POST', path: '/api/search/rebuild' }),

  submitAddress: json<JobSubmission, ItemRequest>()({ method: 'POST', path: '/api/submissions', status: 202 }),
  collectItem: json<JobSubmission, ItemRequest>()({ method: 'POST', path: '/api/items', status: 202 }),
  submitPage: json<PageSubmissionResponse, PageSubmissionRequest>()({ method: 'POST', path: '/api/pages', bodyLimit: PAGE_HTML_LIMIT, extension: true }),
  submitPost: json<PostSubmissionResponse, PostSubmissionRequest>()({ method: 'POST', path: '/api/posts', bodyLimit: DOCUMENT_TEXT_LIMIT, extension: true }),
  submitFile: json<FileSubmissionResponse, undefined, FileUploadQuery>()({ method: 'POST', path: '/api/files', bodyLimit: FILE_UPLOAD_BODY_LIMIT }),
  jobs: json<JobPage, undefined, JobListQuery>()({ method: 'GET', path: '/api/jobs', access: 'device-data' }),
  jobSummary: json<{ summary: JobSummary }, undefined, { since?: string }>()({ method: 'GET', path: '/api/jobs/summary', access: 'device-data' }),
  job: json<{ job: JobView }>()({ method: 'GET', path: '/api/jobs/:id', access: 'device-data' }),
  retryJob: json<JobSubmission>()({ method: 'POST', path: '/api/jobs/:id/retry', status: 202 }),
  dismissJob: json<{ job: JobView }>()({ method: 'POST', path: '/api/jobs/:id/dismiss' }),
  activity: json<ActivityPage | ActivitySummaryPage, undefined, ActivityParameters>()({ method: 'GET', path: '/api/activity', access: 'device-data' }),
  activityGroup: json<ActivityGroupPage, undefined, ActivityGroupQuery>()({ method: 'GET', path: '/api/activity/groups/:groupId', access: 'device-data' }),

  sourceTypes: json<{ sourceTypes: SourceTypeInfo[] }>()({ method: 'GET', path: '/api/source-types' }),
  recognizeUrl: json<{ recognition: UrlRecognition }, UrlRequest & { intent?: RecognitionIntent }>()({ method: 'POST', path: '/api/url-recognitions' }),
  previewSubscription: json<{ preview: SubscriptionPreview }, UrlRequest>()({ method: 'POST', path: '/api/subscription-previews' }),
  subscribe: json<JobSubmission, UrlRequest & { settings?: Partial<SubscriptionSettings> }>()({ method: 'POST', path: '/api/subscriptions', status: 202 }),
  subscriptions: json<SubscriptionList, undefined, { type?: string }>()({ method: 'GET', path: '/api/subscriptions' }),
  subscription: json<SubscriptionDetail>()({ method: 'GET', path: '/api/subscriptions/:type/:id' }),
  updateSubscription: json<{ subscription: SubscriptionBase; submission: JobSubmission | null }, SubscriptionChange>()({ method: 'PATCH', path: '/api/subscriptions/:type/:id' }),
  applySubscriptionSettings: json<{ updated: number; paused: number }>()({ method: 'POST', path: '/api/subscriptions/:type/:id/apply-settings' }),
  removeSubscription: json<SubscriptionRemoval, undefined, { documents?: 'keep' | 'delete' }>()({ method: 'DELETE', path: '/api/subscriptions/:type/:id' }),
} as const;

/** The path of `route` with each `:name` replaced by its encoded value in `params`. */
export function routePath<Path extends string>(
  route: { path: Path },
  params: string extends Path ? Record<string, string> : Record<PathParams<Path>, string>,
): string {
  return route.path.replace(/:(\w+)/gu, (match, name: string) => {
    const value = (params as Record<string, string>)[name];
    return value === undefined ? match : encodeURIComponent(value);
  });
}
