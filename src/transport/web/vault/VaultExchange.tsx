import { useRef, useState, type ReactNode } from 'react';
import type { ExportResult, ExportSuggestion, ImportMode, ImportPreview, ImportResult, TransferStatus } from '../../../shared/vault/vault-types.js';
import { api } from '../api/api-client.js';
import { ApiError } from '../api/api-error.js';
import { readUntil } from '../api/read-until.js';
import { showModalOnMount } from '../infra/dialog.js';
import { useUnmountSignal } from '../infra/lifecycle.js';
import { changeHub, useLiveRead } from '../infra/use-changes.js';
import { useRead } from '../infra/use-read.js';
import {
  changeText, hasChanges, importApplyOutcome, localNewerText, progressText, revealLabel, sourceText, transferRunning,
  type ImportApplyOutcome,
} from './transfer-presentation.js';

export const errorText = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;

export function useDialogSignal(): { begin: () => AbortSignal; stop: () => void } {
  const untilUnmount = useUnmountSignal();
  const active = useRef<AbortController | null>(null);
  return {
    begin: () => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      return AbortSignal.any([controller.signal, untilUnmount()]);
    },
    stop: () => {
      active.current?.abort();
      active.current = null;
    },
  };
}

export function ExchangeActions({ onNotice }: { onNotice: (message: string) => void }) {
  const exportFlow = useExportFlow();
  const importFlow = useImportFlow(onNotice);
  const [problem, setProblem] = useState<string | null>(null);
  const desktop = window.xrCollectorDesktop;

  async function choose(kind: 'export' | 'import'): Promise<void> {
    setProblem(null);
    if (!desktop) {
      if (kind === 'export') exportFlow.openInput();
      else importFlow.openInput();
      return;
    }
    try {
      if (kind === 'export') {
        const file = await desktop.chooseExportFile();
        if (file) void exportFlow.run(file.path, file.overwriteConfirmed, true);
      } else {
        const file = await desktop.chooseImportFile();
        if (file) void importFlow.compare(file);
      }
    } catch (error) {
      setProblem(`無法開啟檔案選擇視窗：${errorText(error, '請稍後再試。')}`);
    }
  }

  return <>
    <div className="settings-line vault-exchange-actions" data-testid="vault-exchange">
      <button type="button" className="button" onClick={() => void choose('import')} data-testid="vault-import">匯入…</button>
      <button type="button" className="button" onClick={() => void choose('export')} data-testid="vault-export">匯出…</button>
    </div>
    {problem ? <p className="add-problem" role="alert">{problem}</p> : null}
    {exportFlow.state ? <ExportDialog state={exportFlow.state} onRun={exportFlow.run} onReveal={exportFlow.reveal}
      onKeepExisting={exportFlow.keepExisting} onClose={exportFlow.close} /> : null}
    {importFlow.state ? <ImportDialog state={importFlow.state} onCompare={importFlow.compare} onMode={importFlow.setMode}
      onApply={importFlow.apply} onReveal={importFlow.reveal} onCancel={importFlow.cancel} onClose={importFlow.close} /> : null}
  </>;
}

export function Modal({ title, width, busy, onDismiss, children, testId }: {
  title: string; width?: 'form' | 'wide'; busy: boolean; onDismiss: () => void; children: ReactNode; testId: string;
}) {
  return <dialog ref={showModalOnMount} className={width ? `confirm-dialog transfer-dialog ${width}` : 'confirm-dialog transfer-dialog'}
    aria-labelledby={`${testId}-title`} data-testid={testId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onDismiss(); }}>
    <h2 id={`${testId}-title`}>{title}</h2>
    {children}
  </dialog>;
}

export function useTransferProgress(active: boolean): string {
  const { value: status } = useLiveRead(['transfer'], (signal) => api.vaultTransferStatus(signal), [], { enabled: active });
  return active && status && transferRunning(status) ? progressText(status) : '';
}

export function followTransfer(signal: AbortSignal): Promise<TransferStatus> {
  return readUntil(changeHub, () => api.vaultTransferStatus(signal), (status) => !transferRunning(status), (change) => change.kind === 'vault', signal);
}

export function Progress({ progress, fallback }: { progress: string; fallback: string }) {
  return <p className="transfer-progress" role="status" data-testid="transfer-progress"><span className="spinner" aria-hidden="true" />{progress || fallback}</p>;
}

export function PathField({ label, value, onChange, testId, hint }: {
  label: string; value: string; onChange: (value: string) => void; testId: string; hint?: string;
}) {
  return <label className="path-field">
    <span className="field-label">{label}</span>
    <input className="url-input" value={value} spellCheck={false} onChange={(event) => onChange(event.target.value)} data-testid={testId} />
    {hint ? <span className="field-hint">{hint}</span> : null}
  </label>;
}

type PathInput = { loaded: false } | { loaded: true; path: string };

function useSuggestedPath(
  given: string | undefined,
  pick: (suggestion: ExportSuggestion) => string,
  suggest = given === undefined,
): [PathInput, (path: string) => void] {
  const [typed, setTyped] = useState<string | null>(null);
  const suggestion = useRead((signal) => api.exportSuggestion(signal), [], { enabled: suggest });
  const input: PathInput = typed !== null ? { loaded: true, path: typed }
    : given !== undefined ? { loaded: true, path: given }
      : suggestion.value ? { loaded: true, path: pick(suggestion.value) }
        : suggestion.error ? { loaded: true, path: '' } : { loaded: false };
  return [input, setTyped];
}

type ExportState =
  | { phase: 'input'; failure: string | null }
  | { phase: 'running'; path: string; fromDesktop: boolean }
  | { phase: 'exists'; path: string; fromDesktop: boolean }
  | { phase: 'done'; result: ExportResult; failure: string | null }
  | { phase: 'failed'; failure: string };

function useExportFlow() {
  const [state, setState] = useState<ExportState | null>(null);
  const signal = useDialogSignal();
  const desktop = window.xrCollectorDesktop;

  function openInput(): void {
    signal.stop();
    setState({ phase: 'input', failure: null });
  }

  function close(): void {
    signal.stop();
    setState(null);
  }

  async function run(path: string, overwrite: boolean, fromDesktop: boolean): Promise<void> {
    const currentSignal = signal.begin();
    setState({ phase: 'running', path, fromDesktop });
    try {
      const status = await api.exportVault(path, overwrite);
      if (currentSignal.aborted) return;
      setState({ phase: 'done', result: status.result, failure: null });
    } catch (error) {
      if (currentSignal.aborted) return;
      if (error instanceof ApiError && error.code === 'file_exists') {
        setState({ phase: 'exists', path, fromDesktop });
        return;
      }
      const failure = errorText(error, '匯出失敗，請稍後再試。');
      setState(fromDesktop ? { phase: 'failed', failure } : { phase: 'input', failure });
    }
  }

  async function reveal(): Promise<void> {
    setState((current) => (current?.phase === 'done' ? { ...current, failure: null } : current));
    try {
      await desktop?.revealTransferFile();
    } catch (error) {
      const failure = errorText(error, '無法開啟資料夾。');
      setState((current) => (current?.phase === 'done' ? { ...current, failure } : current));
    }
  }

  function keepExisting(): void {
    if (state?.phase !== 'exists') return;
    if (state.fromDesktop) close();
    else setState({ phase: 'input', failure: null });
  }

  return { state, openInput, run, reveal, keepExisting, close };
}

function ExportDialog({ state, onRun, onReveal, onKeepExisting, onClose }: {
  state: ExportState;
  onRun: (path: string, overwrite: boolean, fromDesktop: boolean) => Promise<void>;
  onReveal: () => Promise<void>;
  onKeepExisting: () => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useSuggestedPath(undefined, (suggestion) => suggestion.path, state.phase === 'input');
  const progress = useTransferProgress(state.phase === 'running');
  const desktop = window.xrCollectorDesktop;
  const failure = 'failure' in state ? state.failure : null;

  return <Modal title="匯出知識庫" busy={state.phase === 'running'} onDismiss={onClose} testId="export-dialog">
    {state.phase === 'input' && target.loaded ? <>
      <PathField label="匯出檔位置" value={target.path} onChange={setTarget} testId="export-path" hint="完整路徑，檔名以 .zip 結尾。" />
    </> : null}
    {state.phase === 'running' ? <Progress progress={progress} fallback="處理中…" /> : null}
    {state.phase === 'exists' ? <div data-testid="export-exists">
      <p>已有同名檔案，要覆蓋嗎？</p>
      <code className="setting-path">{state.path}</code>
    </div> : null}
    {state.phase === 'done' ? <>
      <p className="transfer-done" role="status">匯出完成。</p>
      <code className="setting-path" data-testid="export-result-path">{state.result.exportPath}</code>
    </> : null}
    {failure ? <p className="add-problem" role="alert">{failure}</p> : null}
    <div className="dialog-actions">
      {state.phase === 'input' ? <>
        <button type="button" className="button" onClick={onClose}>取消</button>
        <button type="button" className="button primary" disabled={!target.loaded || !target.path.trim()}
          onClick={() => { if (target.loaded) void onRun(target.path.trim(), false, false); }} data-testid="export-confirm">匯出</button>
      </> : null}
      {state.phase === 'exists' ? <>
        <button type="button" className="button" onClick={onKeepExisting} data-testid="export-keep">取消</button>
        <button type="button" className="button primary" onClick={() => void onRun(state.path, true, state.fromDesktop)} data-testid="export-replace">覆蓋</button>
      </> : null}
      {state.phase === 'done' && desktop ? <button type="button" className="button" onClick={() => void onReveal()} data-testid="export-reveal">{revealLabel(desktop.platform)}</button> : null}
      {state.phase === 'done' || state.phase === 'failed' ? <button type="button" className="button primary" onClick={onClose} data-testid="transfer-close">完成</button> : null}
    </div>
  </Modal>;
}

type FailedApply = Exclude<ImportApplyOutcome, { kind: 'imported' }> | { kind: 'unfollowed'; reason: string };

async function applyAndFollow(id: string, how: ImportMode, signal: AbortSignal): Promise<ImportApplyOutcome | { kind: 'unfollowed'; reason: string }> {
  try {
    await api.applyImport(id, how);
  } catch (error) {
    return { kind: 'unchanged', reason: errorText(error, '') };
  }
  let status: TransferStatus;
  try {
    status = await followTransfer(signal);
  } catch (error) {
    return { kind: 'unfollowed', reason: errorText(error, '無法讀取匯入進度。') };
  }
  return importApplyOutcome(status);
}

type ImportState =
  | { phase: 'input'; initialPath: string | undefined; failure: string | null }
  | { phase: 'comparing'; sourcePath: string }
  | { phase: 'preview'; sourcePath: string; preview: ImportPreview; mode: ImportMode }
  | { phase: 'applying'; sourcePath: string }
  | { phase: 'done'; result: ImportResult }
  | { phase: 'partial'; backupPath: string; failure: string | null };

function useImportFlow(onNotice: (message: string) => void) {
  const [state, setState] = useState<ImportState | null>(null);
  const signal = useDialogSignal();
  const desktop = window.xrCollectorDesktop;

  function openInput(): void {
    signal.stop();
    setState({ phase: 'input', initialPath: undefined, failure: null });
  }

  function close(imported: boolean): void {
    signal.stop();
    setState(null);
    if (imported) onNotice('匯入完成。');
  }

  async function compare(path: string): Promise<void> {
    const currentSignal = signal.begin();
    setState({ phase: 'comparing', sourcePath: path });
    try {
      const next = await api.previewImport(path);
      if (currentSignal.aborted) return;
      setState({ phase: 'preview', sourcePath: path, preview: next, mode: 'merge' });
    } catch (error) {
      if (currentSignal.aborted) return;
      setState({ phase: 'input', initialPath: path, failure: errorText(error, '無法讀取這個匯出檔。') });
    }
  }

  function showFailedApply(failed: FailedApply, sourcePath: string): void {
    if (failed.kind === 'partial') {
      setState({ phase: 'partial', backupPath: failed.backupPath, failure: null });
      return;
    }
    setState({
      phase: 'input',
      initialPath: sourcePath,
      failure: failed.kind === 'unchanged' ? `匯入失敗，知識庫未變更。${failed.reason}` : failed.reason,
    });
  }

  async function reveal(): Promise<void> {
    setState((current) => (current?.phase === 'partial' ? { ...current, failure: null } : current));
    try {
      await desktop?.revealTransferFile();
    } catch (error) {
      const failure = errorText(error, '無法開啟資料夾。');
      setState((current) => (current?.phase === 'partial' ? { ...current, failure } : current));
    }
  }

  async function apply(previewId: string, how: ImportMode): Promise<void> {
    const sourcePath = state?.phase === 'preview' ? state.sourcePath : '';
    const currentSignal = signal.begin();
    setState({ phase: 'applying', sourcePath });
    const applied = await applyAndFollow(previewId, how, currentSignal);
    if (currentSignal.aborted) return;
    if (applied.kind !== 'imported') { showFailedApply(applied, sourcePath); return; }
    setState({ phase: 'done', result: applied.result });
  }

  function setMode(mode: ImportMode): void {
    setState((current) => (current?.phase === 'preview' ? { ...current, mode } : current));
  }

  async function cancel(): Promise<void> {
    if (state?.phase === 'preview') await api.cancelImport(state.preview.id).catch(() => undefined);
    close(false);
  }

  return { state, openInput, compare, setMode, apply, reveal, cancel, close };
}

function ImportDialog({ state, onCompare, onMode, onApply, onReveal, onCancel, onClose }: {
  state: ImportState;
  onCompare: (path: string) => Promise<void>;
  onMode: (mode: ImportMode) => void;
  onApply: (previewId: string, how: ImportMode) => Promise<void>;
  onReveal: () => Promise<void>;
  onCancel: () => Promise<void>;
  onClose: (imported: boolean) => void;
}) {
  const initialPath = state.phase === 'input' ? state.initialPath : undefined;
  const [source, setSource] = useSuggestedPath(initialPath, (suggestion) => `${suggestion.folder}/`, state.phase === 'input' && initialPath === undefined);
  const progress = useTransferProgress(state.phase === 'comparing' || state.phase === 'applying');
  const desktop = window.xrCollectorDesktop;

  const failure = 'failure' in state ? state.failure : null;
  const preview = state.phase === 'preview' ? state.preview : null;
  const mode = state.phase === 'preview' ? state.mode : 'merge';
  const exported = preview ? sourceText(preview.package) : null;
  const header = preview ? <p className="merge-source" data-testid="import-source">
    <span>{preview.package.fileName}</span>{exported ? <span className="hint">・{exported}</span> : null}
  </p> : null;
  const mergeable = !!preview && hasChanges(preview.merge);
  const replaceable = !!preview && preview.localNewer > 0;
  const choosing = mergeable || mode === 'replace';

  return <Modal title="匯入" width="wide" busy={state.phase === 'comparing' || state.phase === 'applying'}
    onDismiss={() => { if (state.phase === 'done') onClose(true); else if (state.phase === 'partial') onClose(false); else void onCancel(); }} testId="import-dialog">
    {state.phase === 'input' && source.loaded ? <>
      <PathField label="匯出檔" value={source.path} onChange={setSource} testId="import-path" hint="完整路徑，例如另一台電腦匯出的 .zip 檔。" />
    </> : null}
    {state.phase === 'comparing' ? <Progress progress={progress} fallback="正在比對…" /> : null}
    {state.phase === 'preview' && choosing ? <div data-testid="import-preview">
      {header}
      <p className="merge-counts" data-testid="import-counts"
        data-documents-removed={state.preview[state.mode].documents.removed}
        data-subscriptions-removed={state.preview[state.mode].subscriptions.removed}>{changeText(state.preview[state.mode])}</p>
      <div className="import-options" role="radiogroup" aria-label="匯入方式">
        <label className={state.mode === 'merge' ? 'import-option active' : 'import-option'} data-testid="import-mode-merge">
          <input type="radio" name="import-mode" checked={state.mode === 'merge'} onChange={() => onMode('merge')} />
          <div><strong>合併</strong></div>
        </label>
        <label className={state.mode === 'replace' ? 'import-option active' : 'import-option'} data-testid="import-mode-replace">
          <input type="radio" name="import-mode" checked={state.mode === 'replace'} onChange={() => onMode('replace')} />
          <div><strong>完全取代</strong></div>
        </label>
      </div>
    </div> : null}
    {state.phase === 'preview' && !choosing ? <div data-testid="import-nothing">
      {header}
      <p>沒有需要匯入的內容</p>
      {state.preview.localNewer ? <p className="hint" data-testid="import-local-newer">{localNewerText(state.preview.localNewer)}</p> : null}
    </div> : null}
    {state.phase === 'applying' ? <Progress progress={progress} fallback="正在匯入…" /> : null}
    {state.phase === 'done' ? <div data-testid="import-done">
      <p className="transfer-done" role="status">匯入完成。</p>
      <p className="merge-counts">{changeText(state.result.imported)}</p>
    </div> : null}
    {state.phase === 'partial' ? <div data-testid="import-partial">
      <p className="add-problem" role="alert">匯入未完成，部分內容已更新。用匯入前的備份以「完全取代」匯入即可還原。</p>
      <code className="setting-path" data-testid="import-backup-path">{state.backupPath}</code>
    </div> : null}
    {failure ? <p className="add-problem" role="alert">{failure}</p> : null}
    <div className="dialog-actions">
      {state.phase === 'input' ? <>
        <button type="button" className="button" onClick={() => onClose(false)}>取消</button>
        <button type="button" className="button primary" disabled={!source.loaded || !source.path.trim()}
          onClick={() => { if (source.loaded) void onCompare(source.path.trim()); }} data-testid="import-compare">比對</button>
      </> : null}
      {state.phase === 'preview' && !choosing ? <>
        {replaceable ? <button type="button" className="button" onClick={() => onMode('replace')}
          data-testid="import-replace-instead">完全取代…</button> : null}
        <button type="button" className="button primary" onClick={() => void onCancel()} data-testid="import-close">完成</button>
      </> : null}
      {state.phase === 'preview' && choosing ? <>
        <button type="button" className="button" onClick={() => void onCancel()} data-testid="import-cancel">取消</button>
        {state.mode === 'merge'
          ? <button type="button" className="button primary" onClick={() => void onApply(state.preview.id, 'merge')} data-testid="import-confirm">匯入</button>
          : <button type="button" className="button danger" onClick={() => void onApply(state.preview.id, 'replace')} data-testid="import-replace">取代</button>}
      </> : null}
      {state.phase === 'done' ? <button type="button" className="button primary" onClick={() => onClose(true)} data-testid="transfer-close">完成</button> : null}
      {state.phase === 'partial' ? <>
        {desktop ? <button type="button" className="button" onClick={() => void onReveal()} data-testid="import-backup-reveal">顯示位置</button> : null}
        <button type="button" className="button primary" onClick={() => onClose(false)} data-testid="transfer-close">完成</button>
      </> : null}
    </div>
  </Modal>;
}
