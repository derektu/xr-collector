import { useState, useSyncExternalStore } from 'react';
import { errorText } from '../../../shared/lib/errors.js';
import { settingsErrors } from '../../../shared/sources/collection-settings.js';
import type {
  CollectionSchedule,
  SubscriptionDetail as Detail,
} from '../../../shared/subscriptions/subscription-types.js';
import type { SourceTypeInfo } from '../../../shared/sources/source-info-types.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import { api } from '../api/api-client.js';
import { ApiError } from '../api/api-error.js';
import { useController } from '../infra/lifecycle.js';
import { useLiveRead } from '../infra/use-changes.js';
import { CollectionSettingsFields } from './CollectionSettingsFields.js';
import { ConfirmApplySettings } from './ConfirmApplySettings.js';
import { ConfirmRemove } from './ConfirmRemove.js';
import { readerPath } from '../documents/document-presentation.js';
import { openInApp } from '../shell/history-navigation.js';
import { Icon, SourceIcon } from '../shell/icons.js';
import {
  collectionEntryLabel,
  displayUrl,
  initials,
  nextCheckLabel,
  retryCauseLabel,
  shortTimeLabel,
  sourcePath,
} from './source-presentation.js';
import { subscriptionStatusData, subscriptionStatusText, subscriptionStatusTone } from './subscription-presentation.js';
import { useSourceDeclarations } from './source-declarations.js';
import type { SettingsDraft } from './settings-form.js';
import {
  SubscriptionSettingsControl,
  type SettingsSaveState,
  type SubscriptionSettingsSnapshot,
} from './subscription-settings-control.js';

type State = { kind: 'loading' } | { kind: 'ready'; detail: Detail } | { kind: 'missing' } | { kind: 'error'; message: string };

function readState({ value, error }: { value: Detail | null; error: unknown }): State {
  if (error instanceof ApiError && error.code === 'subscription_not_found') return { kind: 'missing' };
  if (error) return { kind: 'error', message: errorText(error, '無法讀取這個訂閱。') };
  return value ? { kind: 'ready', detail: value } : { kind: 'loading' };
}

function useSubscriptionSettings(
  loaded: Detail['subscription'] | null,
  declarations: SourceDeclarations,
  onSaved: () => void,
): {
  snapshot: SubscriptionSettingsSnapshot;
  edit: (patch: SettingsDraft) => void;
  commit: () => void;
} {
  const [control] = useState(() => new SubscriptionSettingsControl({
    fields: (sourceType) => declarations.subscription(sourceType)?.fields ?? [],
    parsePatch: (sourceType, draft) => declarations.subscription(sourceType)?.parseSettingsPatch(draft, { allowEmpty: true }) ?? null,
    save: (sourceType, subscriptionId, patch) => api.updateSubscriptionSettings(sourceType, subscriptionId, patch),
    onSaved,
  }));
  useController({
    start: () => control.mount(),
    close: () => control.unmount(),
  }, []);
  useController({
    start: () => {
      if (loaded) control.open(loaded.type, loaded.id, loaded.settings);
    },
    close: () => undefined,
  }, [loaded?.type, loaded?.id]);
  const snapshot = useSyncExternalStore(control.subscribe, control.snapshot);
  return {
    snapshot,
    edit: (patch) => control.edit(patch),
    commit: () => control.commit(),
  };
}

export function SourceDetail({ type, id, sourceTypes, schedule, onBack, onOpenDocument, onOpenActivityGroup, onNotice, onRemoved }: {
  type: string;
  id: string;
  sourceTypes: SourceTypeInfo[];
  schedule: CollectionSchedule | null;
  onBack: () => void;
  onOpenDocument: (documentId: string) => void;
  onOpenActivityGroup: (groupId: string, returnPath: string) => void;
  onNotice: (message: string, tone?: 'ok' | 'error') => void;
  onRemoved: (message: string) => void;
}) {
  const declarations = useSourceDeclarations();
  const today = new Date();
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [applying, setApplying] = useState(false);
  const [reload, setReload] = useState(0);

  const read = useLiveRead(['subscriptions'], (signal) => api.subscriptionDetail(type, id, signal), [type, id, reload]);
  const state = readState(read);
  const loaded = state.kind === 'ready' ? state.detail.subscription : null;
  const settings = useSubscriptionSettings(loaded, declarations, () => setReload((value) => value + 1));

  const back = <button type="button" className="back-link" onClick={onBack}><Icon name="back" size={15} />訂閱</button>;
  if (state.kind === 'loading') return <>{back}<p className="loading" role="status">正在讀取…</p></>;
  if (state.kind === 'error') return <>{back}<p className="load-error" role="alert">{state.message}</p></>;
  if (state.kind === 'missing') {
    return <>{back}<section className="empty-state" data-testid="source-missing">
      <h1 className="page-title" tabIndex={-1} data-page-heading>找不到這個訂閱</h1>
    </section></>;
  }

  const { subscription: source, collection } = state.detail;
  const paused = source.status === 'paused';
  const typeInfo = sourceTypes.find((candidate) => candidate.id === source.type);
  const fields = typeInfo?.settings ?? [];

  async function toggle(): Promise<void> {
    setBusy(true);
    try {
      await api.setSubscriptionEnabled(source.type, source.id, paused);
      onNotice(paused ? `已恢復「${source.title}」，開始檢查。` : `已暫停「${source.title}」。`);
    } catch (error) {
      onNotice(errorText(error, '操作失敗，請稍後再試。'), 'error');
    } finally {
      setBusy(false);
    }
  }

  const currentKey = `${source.type}:${source.id}`;
  const activeSettings = settings.snapshot.subscriptionKey === currentKey;
  const shownSettings = activeSettings ? settings.snapshot.shown : source.settings;
  const saving: SettingsSaveState = activeSettings ? settings.snapshot.saving : { kind: 'idle' };
  const unsaved = activeSettings ? settings.snapshot.unsaved : false;
  const showSaved = activeSettings ? settings.snapshot.showSaved : false;
  const canApplyAll = settingsErrors(fields, shownSettings).length === 0
    && saving.kind !== 'saving'
    && saving.kind !== 'error'
    && !unsaved;

  const returnPath = sourcePath(type, id);

  return <div className="source-detail" data-testid="source-detail">
    {back}
    <header className="detail-header">
      <span className="avatar large" aria-hidden="true">{initials(source.title)}</span>
      <div className="detail-heading">
        <div className="detail-title-line">
          <h1 className="page-title" tabIndex={-1} data-page-heading>{source.title}</h1>
          <span className={`status-chip ${subscriptionStatusTone(source.checkStatus)}`} data-testid="detail-status" {...subscriptionStatusData(source.checkStatus)}>{subscriptionStatusText(source.checkStatus, today)}</span>
        </div>
        <p className="detail-kind"><SourceIcon name={typeInfo?.icon ?? 'file'} size={14} />{source.kindLabel} ·
          <a href={source.url} target="_blank" rel="noopener noreferrer">{displayUrl(source.url)}</a></p>
      </div>
      <div className="header-actions">
        <button type="button" className="button" disabled={busy} onClick={() => void toggle()} data-testid="detail-toggle">
          <Icon name={paused ? 'play' : 'pause'} size={15} />{paused ? '恢復' : '暫停'}
        </button>
        <button type="button" className="button danger-outline" onClick={() => setRemoving(true)}>移除</button>
      </div>
    </header>

    {source.checkFailures && (source.autoPausedAt || source.status === 'error')
      ? <p className="detail-problem" role="alert" data-testid="detail-problem"
        data-kind={source.autoPausedAt ? 'auto_paused' : 'failing'} data-failures={source.checkFailures.count} data-error-code={source.checkFailures.error.code}>{source.autoPausedAt
        ? `連續失敗 ${source.checkFailures.count} 次，${shortTimeLabel(source.autoPausedAt, today)} 自動暫停：`
        : `最近一次檢查失敗（連續 ${source.checkFailures.count} 次）：`}{source.checkFailures.error.message}</p>
      : null}
    {source.checkStatus.state === 'retrying'
      ? <p className="detail-retry" data-testid="detail-retry-reason" data-cause={source.checkStatus.cause.reason}>{retryCauseLabel(declarations, source.type, source.checkStatus.cause)}</p> : null}

    <dl className="stats">
      <div><dt>文件</dt><dd>{source.documentCount}</dd></div>
      <div><dt>最近新增</dt><dd>{source.lastCollectedAt ? shortTimeLabel(source.lastCollectedAt, today) : '—'}</dd></div>
      <div><dt>上次檢查</dt><dd data-testid="detail-last-checked" data-at={source.lastCheckedAt ?? undefined}>{source.lastCheckedAt ? shortTimeLabel(source.lastCheckedAt, today) : '尚未檢查'}</dd></div>
      <div><dt>新增時間</dt><dd>{shortTimeLabel(source.addedAt, today)}</dd></div>
    </dl>

    <section className="panel settings-panel" data-testid="detail-settings">
      <div className="panel-heading">
        <h2>收集設定</h2>
        {saving.kind === 'saving' ? <span className="save-state" role="status">儲存中…</span> : null}
        {showSaved ? <span className="save-state saved" role="status" data-testid="settings-saved">已儲存</span> : null}
        <span className="panel-spacer" />
        <button type="button" className="button small" disabled={!canApplyAll} onClick={() => setApplying(true)}
          data-testid="apply-settings">套用到所有 {source.kindLabel}</button>
      </div>
      <div className="panel-body">
        <CollectionSettingsFields idPrefix="detail-settings" type={source.type} fields={fields} value={shownSettings}
          onChange={settings.edit} onCommitNumber={settings.commit} />
        {saving.kind === 'error' ? <p className="add-problem" role="alert">{saving.message}</p> : null}
        <p className="next-check" data-testid="detail-next-check">下次檢查 {nextCheckLabel(source, schedule?.enabled ?? null, today)}</p>
      </div>
    </section>

    <section className="panel collection-panel" data-testid="detail-collection">
      <div className="panel-heading"><h2>收集紀錄</h2></div>
      {collection.length === 0 ? <p className="panel-text muted">還沒有收集紀錄。</p>
        : <ul className="collection-rows">{collection.map((entry) => {
          const label = collectionEntryLabel(declarations, entry, source.type, today);
          const when = <span className="collection-when">{shortTimeLabel(entry.at, today)}</span>;
          if (entry.kind === 'collected') {
            return <li key={`document:${entry.documentId}`} className="collection-row collected" data-testid="collection-collected">
              <a href={readerPath(entry.documentId)} onClick={(event) => openInApp(event, () => onOpenDocument(entry.documentId))}>
                <Icon name="check" size={16} /><span className="collection-title">{label.title}</span><span />{when}
              </a>
            </li>;
          }
          if (entry.kind === 'check-group') {
            const failed = entry.result === 'network_error';
            return <li key={entry.groupId} className={`collection-row check${failed ? ' error' : ''}`} data-testid="collection-check-group"
              data-group={entry.groupId} data-result={entry.result} data-count={entry.count}>
              <Icon name={failed ? 'failed' : 'jobs'} size={16} />
              <span className="collection-title">{label.title}</span>
              <span className="collection-detail collection-when">{label.detail}</span>
              <a className="inline-link" href={`/activity?${new URLSearchParams({ group: entry.groupId, return: returnPath }).toString()}`}
                onClick={(event) => openInApp(event, () => onOpenActivityGroup(entry.groupId, returnPath))}>查看細節</a>
            </li>;
          }
          const key = entry.kind === 'check' ? `check:${entry.jobId}` : `${entry.kind}:${entry.key}`;
          return <li key={key} className={`collection-row ${entry.kind}`} data-testid={`collection-${entry.kind}`}
            {...(entry.kind === 'check' ? { 'data-job': entry.jobId, 'data-at': entry.at, 'data-created': entry.created, 'data-error-code': entry.error?.code } : {})}>
            <Icon name={entry.kind === 'check' ? 'jobs' : entry.kind} size={16} />
            <span className="collection-title">{label.title}</span>
            <span className="collection-detail">{label.detail}</span>
            {when}
          </li>;
        })}</ul>}
    </section>

    {applying ? <ConfirmApplySettings source={source} onCancel={() => setApplying(false)}
      onApplied={(message) => { setApplying(false); onNotice(message); }} /> : null}
    {removing ? <ConfirmRemove source={source} onCancel={() => setRemoving(false)} onRemoved={(message) => { setRemoving(false); onRemoved(message); }} /> : null}
  </div>;
}
