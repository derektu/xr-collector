import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { errorText } from '../../shared/lib/errors.js';
import { throwFirstRejection } from '../../shared/lib/serial.js';
import type { BuildInfo } from '../../shared/api/update-types.js';
import type { TranscriptSearch } from '../../shared/api/search-types.js';
import type {
  NewVaultCheck,
  ReadyVaultSetupStatus,
  VaultSetup,
  VaultSetupRequest,
  VaultSetupResult,
  VaultSetupStatus,
  TransferStatus,
} from '../../shared/vault/vault-types.js';
import type { ActivityAccess } from '../../shared/activity/activity-types.js';
import { loadBuildInfo, type UpdateAccess } from '../../domain/updates/index.js';
import { ChangeFeed } from './change-feed.js';
import { CollectionPause } from '../../shared/jobs/collection-pause.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type { LoginStartupAccess } from '../../shared/api/login-startup.js';
import { Connectivity, type ConnectivityOptions, type JobManager } from '../../domain/jobs/index.js';
import { openJobRecords, type JobRecords } from './job-records.js';
import { openAgentConnection, type AgentConnectionHandle, type OpenedAgentConnection } from './agent-connection.js';
import { DEVELOPMENT_AGENT_PORT } from './agent-connection-defaults.js';
import { openExtensionConnection, type ExtensionConnectionAccess } from './extension-connection.js';
import { DeviceVaults, type DocumentService, type VaultOperations } from '../../domain/vault/index.js';
import { VaultWorkspace, type WorkspaceOptions } from './vault-workspace.js';
import type { Pacing } from '../../domain/pacing/index.js';
import {
  itemPreviewer, providedFileCapturer, providedHtmlCapturer,
  type ItemPreviewer, type ProvidedFileCapturer, type ProvidedHtmlCapturer,
} from '../../domain/sources/index.js';
import type { CollectionScheduler, SubscriptionServices } from '../../domain/subscriptions/index.js';
import { NotificationCenter, type SystemNotificationAdapter } from '../../domain/notifications/index.js';
import type { EventType } from '../../shared/activity/event-catalog.js';
import type { CollectorRuntimeState, CollectorRuntimeStatus, NotificationAccess } from '../../shared/api/device-types.js';
import type { LogReader, LogWriter } from '../../shared/log/log-types.js';


export type VaultServiceOptions = Omit<
  WorkspaceOptions,
  'root' | 'selection' | 'createdBy' | 'pause' | 'connectivity' | 'sources' | 'log' | 'jobStore' | 'fixedLocation' | 'noteChange' | 'onAutoPaused'
>;

export interface CollectorRuntimeOptions {
  buildInfo?: BuildInfo;
  profilePath: string;
  log: LogWriter & LogReader;
  sources: SourceRegistry;
  /** Null starts no Vault services, job records or activity log, and Vault setup is refused. */
  workspace: VaultServiceOptions | null;
  connectivity?: Omit<ConnectivityOptions, 'pause'>;
  pause?: CollectionPause;
  explicitVaultPath?: string;
  newVaultLocation?: string;
  createdBy?: string;
  agentSettingsFile: string;
  skillPath: string;
  agentPort?: number;
  /** The unpacked browser extension this App version ships. */
  extensionPackage: string;
  loginStartup?: LoginStartupAccess;
  startedAtLogin?: boolean;
  updates?: UpdateAccess;
  systemNotifications?: SystemNotificationAdapter;
}

export interface RuntimeServices {
  sources: SourceRegistry;
  log: LogWriter & LogReader;
  buildInfo: BuildInfo;
  changes: ChangeFeed;
  connectivity: Connectivity;
  notifications: NotificationAccess;
  loginStartup?: LoginStartupAccess;
  updates?: UpdateAccess;
  documents?: DocumentService;
  jobs?: JobManager;
  previewItem?: ItemPreviewer;
  providedFile?: ProvidedFileCapturer;
  providedHtml?: ProvidedHtmlCapturer;
  transfer?: VaultOperations;
  subscriptions?: SubscriptionServices;
  schedule?: CollectionScheduler;
  search?: TranscriptSearch;
  pacing?: readonly Pacing[];
  activity?: ActivityAccess;
  runtimeStatus: () => CollectorRuntimeStatus;
  /** Why business routes are unavailable, or null once a Vault is open. */
  notReady: () => string | null;
  vaultSetup: VaultSetup;
  agentConnection: OpenedAgentConnection;
  extensionConnection: ExtensionConnectionAccess;
}

export interface RuntimeListeners {
  close(): Promise<void>;
}

export type StartListeners<L extends RuntimeListeners> = (services: RuntimeServices) => Promise<L>;

const NOT_SET_MESSAGE = '尚未設定 Vault。請在 UI Onboarding 選擇或建立 Vault，或呼叫 POST /api/vault/setup。';

export class CollectorRuntime<L extends RuntimeListeners = RuntimeListeners> {
  readonly instanceId: string;
  readonly profilePath: string;
  readonly listeners: L;
  readonly agentConnection: AgentConnectionHandle;
  readonly pause: CollectionPause;
  readonly connectivity: Connectivity;
  readonly notifications: NotificationCenter;
  readonly changes: ChangeFeed;
  private closing: Promise<void> | null = null;

  private constructor(
    private readonly state: RuntimeState,
    agentConnection: AgentConnectionHandle,
    listeners: L,
    private readonly records: JobRecords | null,
    pause: CollectionPause,
    connectivity: Connectivity,
    notifications: NotificationCenter,
    changes: ChangeFeed,
    private readonly stopFollowing: () => void,
    private readonly providedFile: ProvidedFileCapturer | null,
    private readonly pacing: readonly Pacing[],
  ) {
    this.changes = changes;
    this.pause = pause;
    this.connectivity = connectivity;
    this.notifications = notifications;
    this.instanceId = state.instanceId;
    this.profilePath = state.profilePath;
    this.agentConnection = agentConnection;
    this.listeners = listeners;
  }

  activeVaultId(): string | null { return this.state.activeVaultId(); }

  /** Null while no Vault is in use. */
  transferStatus(): TransferStatus | null { return this.state.transferStatus(); }

  recordDeviceEvent(severity: 'info' | 'warning' | 'error', eventType: EventType, message: string, errorCode?: string): void {
    recordDeviceEvent(this.records, severity, eventType, message, errorCode);
  }

  static async start<L extends RuntimeListeners>(options: CollectorRuntimeOptions, listen: StartListeners<L>): Promise<CollectorRuntime<L>> {
    if (options.workspace) options.sources.checkPlugins(options.workspace.plugins);
    const sources = options.sources;
    const instanceId = randomUUID();
    const profilePath = path.resolve(options.profilePath);
    const createdBy = options.createdBy ?? 'XR Collector';
    const vaults = new DeviceVaults({
      profilePath: options.profilePath, sources, createdBy, log: options.log,
    });
    const log = options.log;
    const changes = new ChangeFeed({ log });
    const records = options.workspace ? await openJobRecords(path.join(options.profilePath, 'jobs'), sources, { log, noteChange: changes.note }) : null;
    const deviceEvent = (severity: 'info' | 'warning' | 'error', eventType: EventType, message: string, errorCode?: string) =>
      recordDeviceEvent(records, severity, eventType, message, errorCode);
    if (options.startedAtLogin) deviceEvent('info', 'device.login_startup_launched', 'XR Collector 由電腦登入自動啟動，並在背景執行。');
    const pause = options.pause ?? new CollectionPause();
    const connectivity = new Connectivity({ ...options.connectivity, pause });
    const notifications = await NotificationCenter.open(options.profilePath, log, options.systemNotifications);
    const pacing = options.workspace?.pacing ?? [];
    const following = [
      pause.subscribe(() => changes.note({ kind: 'connectivity' })),
      ...pacing.map((gate) => gate.subscribe(() => changes.note({ kind: 'pacing', group: gate.group }))),
      options.updates?.subscribe?.(() => changes.note({ kind: 'update' })) ?? (() => undefined),
    ];
    const stopFollowing = () => { for (const stop of following) stop(); };
    const workspaceServices: WorkspaceServices | null = options.workspace && records ? {
      ...options.workspace, sources, log, jobStore: records.jobs, pause, connectivity, noteChange: changes.note,
      onAutoPaused: async (vaultId, sourceType, record) => {
        await notifications.recordAutoPause(vaultId, sourceType, record);
        changes.note({ kind: 'notifications' });
      },
    } : null;
    const providedFile = options.workspace ? providedFileCapturer(options.workspace.plugins) : null;
    const startupService = options.loginStartup;
    const loginStartup: LoginStartupAccess | undefined = startupService ? {
      status: () => startupService.status(),
      update: async (enabled) => {
        try {
          const status = await startupService.update(enabled);
          deviceEvent('info', enabled ? 'device.login_startup_enabled' : 'device.login_startup_disabled',
            enabled ? '已開啟登入電腦時自動啟動。' : '已關閉登入電腦時自動啟動。');
          return status;
        } catch (error) {
          const code = error instanceof CollectorError ? error.code : 'login_startup_failed';
          deviceEvent(code === 'login_startup_requires_approval' ? 'warning' : 'error',
            'device.login_startup_failed', errorText(error, '登入自啟設定失敗。'), code);
          throw error;
        }
      },
    } : undefined;
    const agentSettings = {
      preferredPort: options.agentPort ?? DEVELOPMENT_AGENT_PORT, settingsFile: options.agentSettingsFile, skillPath: options.skillPath, event: deviceEvent,
    };
    let agentConnection: OpenedAgentConnection | null = null;
    let state: RuntimeState | null = null;
    try {
      const buildInfo = options.buildInfo ?? await loadBuildInfo();
      agentConnection = await openAgentConnection(agentSettings);
      const extensionConnection = await openExtensionConnection({
        settingsFile: path.join(options.profilePath, 'extension-settings.json'), packageFolder: options.extensionPackage,
        folder: path.join(options.profilePath, 'extension'), agent: agentConnection.access, event: deviceEvent,
      });
      const initial: Opening = workspaceServices
        ? await CollectorRuntime.openInitial(options, workspaceServices, vaults)
        : { workspace: null, failure: null, message: NOT_SET_MESSAGE };
      state = new RuntimeState({
        instanceId, profilePath, createdBy, vaults, services: workspaceServices, changes, initial,
        ...(options.newVaultLocation ? { newVaultLocation: options.newVaultLocation } : {}),
      });
      const activeState = state;
      const current = () => activeState.requireWorkspace();
      const activity: ActivityAccess | undefined = records ? {
        query: (query) => records.views.query(query, activeState.workspace?.activityScope() ?? { vaultPath: null }),
        summary: (query) => records.views.summary(query, activeState.workspace?.activityScope() ?? { vaultPath: null }),
        group: (groupId, limit, cursor, severity) => records.views.group(groupId, activeState.workspace?.activityScope() ?? { vaultPath: null }, limit, cursor, severity),
        health: () => records.views.health(),
      } : undefined;
      const services = options.workspace ? {
        documents: forwarding(() => current().documents),
        jobs: forwarding(() => current().jobs),
        previewItem: itemPreviewer(options.workspace.plugins),
        ...(providedFile ? { providedFile } : {}),
        providedHtml: providedHtmlCapturer(options.workspace.plugins),
        transfer: forwarding(() => current().operations),
        subscriptions: forwarding(() => current().subscriptions),
        schedule: forwarding(() => current().schedule),
        search: forwarding<TranscriptSearch>(() => current().search),
        ...(options.workspace.pacing ? { pacing: options.workspace.pacing } : {}),
      } : {};
      const notificationState = async () => notifications.view(await activeState.workspace?.notificationSubscriptions() ?? []);
      const notificationAccess: NotificationAccess = {
        read: notificationState,
        update: async (enabled: boolean) => { await notifications.update(enabled); changes.note({ kind: 'notifications' }); return notificationState(); },
      };
      const vaultSetup: VaultSetup = {
        status: () => activeState.vaultStatus(),
        inspect: (vaultPath) => vaults.inspect(vaultPath),
        checkNew: (location, name) => activeState.checkNew(location, name),
        describePackage: (file) => vaults.describePackage(file),
        setup: (request) => activeState.setup(request),
      };
      const listeners = await listen({
        ...services, sources, log, changes, notifications: notificationAccess, buildInfo, connectivity,
        ...(loginStartup ? { loginStartup } : {}), ...(options.updates ? { updates: options.updates } : {}),
        ...(activity ? { activity } : {}),
        runtimeStatus: () => activeState.status(),
        notReady: () => activeState.notReady(),
        vaultSetup, agentConnection, extensionConnection,
      });
      return new CollectorRuntime(activeState, agentConnection.access, listeners, records, pause, connectivity,
        notifications, changes, stopFollowing, providedFile, pacing);
    } catch (error) {
      state?.beginClose();
      await agentConnection?.access.close().catch(() => undefined);
      await state?.workspace?.close().catch(() => undefined);
      await providedFile?.close().catch(() => undefined);
      await Promise.allSettled(pacing.map((gate) => gate.close()));
      await records?.close().catch(() => undefined);
      connectivity.close();
      stopFollowing();
      throw error;
    }
  }

  private static async openInitial(
    options: CollectorRuntimeOptions,
    services: WorkspaceServices,
    vaults: DeviceVaults,
  ): Promise<Opening> {
    const initial = await vaults.initial(options.explicitVaultPath);
    if (initial.kind === 'unset') return { workspace: null, failure: null, message: NOT_SET_MESSAGE };
    if (initial.kind === 'unusable') {
      return {
        workspace: null, failure: { path: initial.path, reason: initial.reason },
        message: `目前選擇的 Vault 無法使用：${initial.reason}請在 UI Onboarding 重新選擇 Vault。`,
      };
    }
    return {
      workspace: await VaultWorkspace.open({
        ...services, root: initial.root, selection: vaults.selection, createdBy: options.createdBy ?? 'XR Collector',
        fixedLocation: Boolean(options.explicitVaultPath),
      }), failure: null, message: '',
    };
  }

  checkNew(location: unknown, name: unknown): Promise<NewVaultCheck> { return this.state.checkNew(location, name); }

  vaultStatus(): VaultSetupStatus { return this.state.vaultStatus(); }

  setup(request: VaultSetupRequest): Promise<VaultSetupResult> { return this.state.setup(request); }

  status(): CollectorRuntimeStatus { return this.state.status(); }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.state.beginClose();
    this.closing = this.closeOnce();
    return this.closing;
  }

  private async closeOnce(): Promise<void> {
    this.connectivity.close();
    this.stopFollowing();
    const listeners = await Promise.allSettled([this.listeners.close()]);
    const fileCloser = this.providedFile ? await Promise.allSettled([this.providedFile.close()]) : [];
    const workspace = this.state.workspace ? await Promise.allSettled([this.state.workspace.close()]) : [];
    const pacing = await Promise.allSettled(this.pacing.map((gate) => gate.close()));
    const store = this.records ? await Promise.allSettled([this.records.close()]) : [];
    try {
      throwFirstRejection([...listeners, ...fileCloser, ...workspace, ...pacing, ...store]);
    } catch (error) {
      this.state.failClose(error);
      throw error;
    }
    this.state.finishClose();
  }
}

interface RuntimeStateOptions {
  instanceId: string;
  profilePath: string;
  newVaultLocation?: string;
  createdBy: string;
  vaults: DeviceVaults;
  services: WorkspaceServices | null;
  changes: ChangeFeed;
  initial: Opening;
}

class RuntimeState {
  readonly instanceId: string;
  readonly profilePath: string;
  private readonly newVaultLocation: string | undefined;
  private readonly createdBy: string;
  private readonly vaults: DeviceVaults;
  private readonly services: WorkspaceServices | null;
  private readonly changes: ChangeFeed;
  private workspaceValue: VaultWorkspace | null;
  private failure: { path: string; reason: string } | null;
  private stateValue: CollectorRuntimeState;
  private message: string;
  private settingUp = false;
  private closingValue = false;

  constructor(options: RuntimeStateOptions) {
    this.instanceId = options.instanceId;
    this.profilePath = options.profilePath;
    this.newVaultLocation = options.newVaultLocation;
    this.createdBy = options.createdBy;
    this.vaults = options.vaults;
    this.services = options.services;
    this.changes = options.changes;
    this.workspaceValue = options.initial.workspace;
    this.failure = options.initial.failure;
    this.stateValue = options.initial.workspace ? 'ready' : 'not_ready';
    this.message = options.initial.workspace ? '服務已就緒。' : options.initial.message;
  }

  get workspace(): VaultWorkspace | null { return this.workspaceValue; }

  beginClose(): void {
    this.closingValue = true;
    this.stateValue = 'stopping';
    this.message = '服務停止中，正在完成已接受的操作。';
  }

  finishClose(): void {
    this.stateValue = 'stopped';
    this.message = '服務已停止。';
  }

  failClose(reason: unknown): void {
    this.stateValue = 'unavailable';
    this.message = errorText(reason, '服務停止失敗。');
  }

  requireWorkspace(): VaultWorkspace {
    if (!this.workspaceValue) throw new CollectorError('vault_not_ready', this.message);
    return this.workspaceValue;
  }

  notReady(): string | null { return this.workspaceValue ? null : this.message; }

  activeVaultId(): string | null { return this.workspaceValue?.activeVaultId() ?? null; }

  transferStatus(): TransferStatus | null { return this.workspaceValue?.operations.status() ?? null; }

  checkNew(location: unknown, name: unknown): Promise<NewVaultCheck> {
    return this.vaults.checkNew(location, name, this.workspaceValue?.activeVaultPath() ?? null);
  }

  vaultStatus(): VaultSetupStatus {
    if (this.workspaceValue) return this.readyVaultStatus(this.workspaceValue);
    return {
      state: 'not_ready',
      newVault: {
        location: this.newVaultLocation ?? path.join(homedir(), 'Documents'),
        name: this.vaults.defaultName,
      },
      failure: this.failure,
    };
  }

  private readyVaultStatus(workspace: VaultWorkspace): ReadyVaultSetupStatus {
    const vaultPath = workspace.activeVaultPath();
    return {
      state: 'ready',
      vaultPath,
      newVault: {
        location: path.dirname(vaultPath),
        name: this.vaults.defaultName,
      },
    };
  }

  async setup(request: VaultSetupRequest): Promise<VaultSetupResult> {
    if (!this.services) throw new CollectorError('vault_not_ready', '此執行環境沒有提供 Vault 服務。');
    if (this.closingValue) throw new CollectorError('vault_busy', '服務正在停止。');
    if (this.workspaceValue) {
      throw new CollectorError('vault_already_set', '已經有使用中的知識庫。要建立或開啟其他知識庫，請使用 POST /api/vault/create 或 POST /api/vault/open。');
    }
    if (this.settingUp) throw new CollectorError('vault_busy', '正在設定知識庫，請等待目前的操作完成。');
    this.settingUp = true;
    try {
      const services = this.services;
      const { workspace, documentCount } = await this.vaults.setUp(request, (root) => VaultWorkspace.open({
        ...services, root, selection: this.vaults.selection, createdBy: this.createdBy,
      }));
      if (this.isClosing()) {
        await workspace.close().catch(() => undefined);
        throw new CollectorError('vault_busy', '服務正在停止。');
      }
      this.workspaceValue = workspace;
      this.failure = null;
      this.stateValue = 'ready';
      this.message = '服務已就緒。';
      this.changes.note({ kind: 'vault', scope: 'contents' });
      return { vault: this.readyVaultStatus(workspace), documentCount };
    } finally {
      this.settingUp = false;
    }
  }

  private isClosing(): boolean {
    return this.closingValue;
  }

  status(): CollectorRuntimeStatus {
    return {
      state: this.stateValue,
      instanceId: this.instanceId,
      profilePath: this.profilePath,
      vaultPath: this.workspaceValue?.activeVaultPath() ?? null,
      message: this.message,
    };
  }
}

function forwarding<T extends object>(target: () => T): T {
  return new Proxy({} as T, {
    get(_object, key) {
      const object = target();
      const value: unknown = Reflect.get(object, key);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}

type WorkspaceServices = VaultServiceOptions & Required<Pick<WorkspaceOptions, 'sources' | 'log' | 'jobStore' | 'pause' | 'connectivity' | 'noteChange' | 'onAutoPaused'>>;

function recordDeviceEvent(records: JobRecords | null, severity: 'info' | 'warning' | 'error', eventType: EventType, message: string, errorCode?: string): void {
  records?.activity.event({ severity, eventType, message, vaultPath: null, jobId: null, ...(errorCode ? { errorCode } : {}) });
}

interface Opening {
  workspace: VaultWorkspace | null;
  failure: { path: string; reason: string } | null;
  message: string;
}
