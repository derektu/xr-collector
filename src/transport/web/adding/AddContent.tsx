import { useRef, useState, type FormEvent } from 'react';
import { errorText } from '../../../shared/lib/errors.js';
import { DOCUMENT_STATUS_OPTIONS, settingsErrors } from '../../../shared/sources/collection-settings.js';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { lastDocumentStatus, parseSubscriptionSettings, rememberDocumentStatus, settingsFor, subscriptionSettingsFor, subscribeWaitsForSettings, type ChosenSettings } from './add-content.js';
import type { RecognitionAction, SourceSettingField, SourceTypeInfo, SubscriptionUrlRecognition, UrlRecognition } from '../../../shared/sources/source-info-types.js';
import type { SettingsDraft } from '../sources/settings-form.js';
import { addAlternative, addDialogTitles, addMismatch, addPlaceholder, isUnsupportedUrl, recognitionIntent, UNSUPPORTED_URL, type AddAlternative, type AddMode } from './add-menu.js';
import { api } from '../api/api-client.js';
import { CollectionSettingsFields } from '../sources/CollectionSettingsFields.js';
import { showModalOnMount } from '../infra/dialog.js';
import { useDebouncedValue } from '../infra/timing.js';
import { useRead } from '../infra/use-read.js';
import { Icon, SourceIcon, SourceTypeBadge } from '../shell/icons.js';
import { SegmentedChoice } from '../shell/SegmentedChoice.js';
import { currentRecognition, initials } from '../sources/source-presentation.js';
import { resumeSummary, subscribeSummary, targetNoun } from '../sources/subscription-presentation.js';
import { useSourceDeclarations } from '../sources/source-declarations.js';

const RECOGNIZE_DELAY_MS = 500;

export function AddContent({ mode: initialMode, sourceTypes, onClose, onDone, onOpenSource }: {
  mode: AddMode;
  sourceTypes: SourceTypeInfo[];
  onClose: () => void;
  onDone: (response: unknown) => void;
  onOpenSource: (type: string, id: string) => void;
}) {
  const declarations = useSourceDeclarations();
  const input = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState(initialMode);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ChosenSettings | null>(null);
  const [collectStatus, setCollectStatus] = useState(() => lastDocumentStatus('collect'));
  const typed = url.trim();
  const settled = useDebouncedValue(typed, RECOGNIZE_DELAY_MS);
  const intent = recognitionIntent(mode);
  const read = useRead(async (signal) => ({ input: settled, recognition: await api.recognizeUrl(settled, intent, signal) }), [settled, intent], { enabled: settled !== '' });
  const recognizing = typed !== '' && (typed !== settled || read.pending);
  const recognitionError = typed !== '' && !recognizing && read.error ? errorText(read.error, '無法辨識這個網址。') : null;

  async function perform(action: RecognitionAction, found: UrlRecognition): Promise<void> {
    setBusy(true);
    setFailure(null);
    try {
      const settings = found.status === 'ready' && found.capability === 'subscription'
        ? parseSubscriptionSettings(declarations, found, subscriptionSettingsFor(chosen, found))
        : null;
      if (action.id === 'subscribe' && settings) rememberDocumentStatus('subscribe', settings.documentStatus);
      if (action.id === 'collect') rememberDocumentStatus('collect', collectStatus);
      const extra = action.id === 'subscribe' && settings ? { settings } : action.id === 'collect' ? { status: collectStatus } : {};
      onDone(await api.performAction({ ...action, request: { ...action.request, body: { ...action.request.body, ...extra } } }));
    } catch (error) {
      setFailure(errorText(error, '操作失敗，請稍後再試。'));
      setBusy(false);
    }
  }

  function switchMode(next: AddMode): void {
    setMode(next);
    input.current?.focus();
  }

  const answer = recognizing || recognitionError ? null : currentRecognition(read.value, url);
  const found = answer?.recognition ?? null;
  const mismatch = found ? addMismatch(declarations, mode, found) : null;
  const unsupported = found !== null && !mismatch && isUnsupportedUrl(found);
  const alternative = found ? addAlternative(mode, found) : null;
  const primary = !mismatch && !unsupported ? answer?.primary ?? null : null;
  const fields = sourceTypes.find((type) => type.id === found?.sourceType)?.settings ?? [];
  const settings = found ? settingsFor(chosen, found) : null;
  const primaryLabel = mode === 'url' ? '加入' : primary?.id === 'resume' ? '恢復訂閱' : '訂閱';
  const invalidSettings = subscribeWaitsForSettings(primary, fields, settings);

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (primary && found && !busy && !invalidSettings) void perform(primary, found);
  }

  return <dialog ref={showModalOnMount} className="add-dialog" aria-labelledby="add-dialog-title" data-testid="add-dialog"
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <form className="add-body" onSubmit={submit}>
      <div className="dialog-titlebar">
        <h2 id="add-dialog-title" data-testid="add-dialog-title">{addDialogTitles(declarations)[mode]}</h2>
        <button type="button" className="icon-only close-button" aria-label="關閉" onClick={onClose}><Icon name="close" /></button>
      </div>
      <label className="field-label" htmlFor="add-url">網址</label>
      <input ref={input} id="add-url" className="url-input" type="text" inputMode="url" value={url} autoComplete="off" spellCheck={false}
        placeholder={addPlaceholder(declarations, mode)} onChange={(event) => { setUrl(event.target.value); setFailure(null); }} data-testid="add-url" data-initial-focus />

      {recognizing ? <p className="add-status" role="status"><span className="spinner" aria-hidden="true" />正在辨識網址…</p> : null}
      {recognitionError ? <p className="add-problem" role="alert">{recognitionError}</p> : null}
      {mismatch ? <div className="add-mismatch" role="alert" data-testid="add-mismatch">
        <p>{mismatch.message}</p>
        <button type="button" className="button small" onClick={() => switchMode(mismatch.switchTo)} data-testid="add-switch">{mismatch.action}</button>
      </div> : null}
      {unsupported ? <p className="add-problem" role="alert" data-testid="add-unsupported">{UNSUPPORTED_URL}</p> : null}
      {found && !mismatch && !unsupported ? <RecognitionCard recognition={found} fields={fields} chosen={chosen} collectStatus={collectStatus} disabled={busy}
        alternative={alternative} onSwitch={switchMode}
        onSettings={(recognition, patch) => setChosen({ recognition, settings: { ...subscriptionSettingsFor(chosen, recognition), ...patch } })}
        onCollectStatus={setCollectStatus} onOpenSource={onOpenSource} /> : null}
      {failure ? <p className="add-problem" role="alert">{failure}</p> : null}

      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>取消</button>
        <button type="submit" className="button primary" disabled={busy || !primary || invalidSettings} data-testid="add-confirm" data-action={primary?.id ?? ''}>{busy ? '處理中…' : primaryLabel}</button>
      </div>
    </form>
  </dialog>;
}

function RecognitionCard({ recognition, fields, chosen, collectStatus, disabled, alternative, onSwitch, onSettings, onCollectStatus, onOpenSource }: {
  recognition: UrlRecognition;
  alternative: AddAlternative | null;
  onSwitch: (mode: AddMode) => void;
  fields: SourceSettingField[];
  chosen: ChosenSettings | null;
  collectStatus: DocumentStatus;
  disabled: boolean;
  onSettings: (recognition: SubscriptionUrlRecognition, patch: SettingsDraft) => void;
  onCollectStatus: (status: DocumentStatus) => void;
  onOpenSource: (type: string, id: string) => void;
}) {
  const declarations = useSourceDeclarations();
  if (recognition.status === 'unsupported') {
    return <div className="recognition-card problem" role="alert" data-testid="recognition-card">
      <p className="card-kind">無法加入這個網址</p>
      <p>{recognition.message}</p>
    </div>;
  }
  if (recognition.status === 'unavailable') {
    return <div className="recognition-card problem" role="alert" data-testid="recognition-card">
      <p className="card-kind">無法讀取 {recognition.kindLabel}</p>
      <p>{recognition.message}</p>
    </div>;
  }
  if (recognition.status === 'login_required') {
    return <div className="recognition-card" data-testid="recognition-card">
      <p className="card-kind">需要先登入 {recognition.login.label}</p>
      <p>{recognition.login.message}</p>
    </div>;
  }
  const target = recognition.target;
  const declaration = declarations.get(recognition.sourceType);
  const collection = declarations.urlCollection(recognition.sourceType);
  if (recognition.capability === 'single') {
    return <div className="recognition-card" data-testid="recognition-card">
      <SourceTypeBadge icon={declaration?.icon ?? 'file'} />
      <div className="card-main">
        <p className="card-kind">{recognition.kindLabel}</p>
        <p className="card-title" data-testid="recognition-title">{target.title ?? target.url.replace(/^https:\/\/(www\.)?/u, '')}</p>
        {collection?.prompts.itemCardText ? <p>{collection.prompts.itemCardText}</p> : null}
        {alternative ? <p className="card-alternative" data-testid="add-alternative">{alternative.message}
          <button type="button" className="inline-link" disabled={disabled} onClick={() => onSwitch(alternative.switchTo)} data-testid="add-alternative-switch"
            data-switch-to={alternative.switchTo}>{alternative.action}</button></p> : null}
        <div className="card-settings">
          <div className="collection-settings">
            <div className="policy-row">
              <span id="add-status-label">存成</span>
              <SegmentedChoice options={DOCUMENT_STATUS_OPTIONS} value={collectStatus} onChange={onCollectStatus} labelledBy="add-status-label"
                disabled={disabled} testId="add-status" />
            </div>
          </div>
        </div>
      </div>
    </div>;
  }
  const subscription = recognition.subscription;
  const settings = subscriptionSettingsFor(chosen, recognition);
  const validSettings = !subscription && settingsErrors(fields, settings).length === 0
    ? parseSubscriptionSettings(declarations, recognition, settings)
    : null;
  return <div className="recognition-card" data-testid="recognition-card">
    <span className="avatar" aria-hidden="true">{initials(target.title ?? '')}</span>
    <div className="card-main">
      <p className="card-kind"><SourceIcon name={declaration?.icon ?? 'file'} size={14} />{recognition.kindLabel}</p>
      <p className="card-title">{target.title}{subscription ? <span className={`status-chip ${subscription.enabled ? 'tracking' : 'paused'}`}>{subscription.enabled ? '已訂閱' : '已暫停'}</span> : null}</p>
      {!subscription ? <>
        {validSettings
          ? <p data-testid="subscribe-summary">{subscribeSummary(declarations, validSettings, recognition.autoCollection, recognition.sourceType)}</p> : null}
        <div className="card-settings">
          <CollectionSettingsFields idPrefix="add-settings" type={recognition.sourceType} fields={fields} value={settings}
            onChange={(patch) => onSettings(recognition, patch)} disabled={disabled} />
        </div>
      </> : null}
      {subscription?.enabled ? <p>已訂閱這個{targetNoun(declarations, recognition.sourceType)}。<button type="button" className="inline-link" onClick={() => onOpenSource(recognition.sourceType, subscription.id)}>查看訂閱</button></p> : null}
      {subscription && !subscription.enabled ? <p data-testid="resume-summary">{resumeSummary(declarations, subscription.settings, recognition.sourceType)}</p> : null}
    </div>
  </div>;
}
