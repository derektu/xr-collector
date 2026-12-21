import { useState } from 'react';
import { errorText } from '../../../shared/lib/errors.js';
import { isTransferRunning } from '../../../shared/vault/transfer-status.js';
import type { RelocationResult, TransferStatus } from '../../../shared/vault/vault-types.js';
import { api } from '../api/api-client.js';
import { ExchangeActions, followTransfer, Modal, PathField, Progress, useTransferProgress } from './VaultExchange.js';
import { useDialogSignal, useUnmountSignal } from '../infra/lifecycle.js';
import { useLiveRead } from '../infra/use-changes.js';
import { useRead } from '../infra/use-read.js';
import { fileName, relocationOutcome, revealLabel, switchesVault } from './transfer-presentation.js';
import { failureNotInPreview, NewVaultFields, useNewVaultCheck } from './NewVaultFields.js';
import { TrashRetention } from './TrashRetention.js';

export function VaultLocationSection({ vaultPath, counts, onNotice }: {
  vaultPath: string | null;
  counts: { documents: number; sources: number } | null;
  onNotice: (message: string) => void;
}) {
  const desktop = window.xrCollectorDesktop;
  const [creating, setCreating] = useState(false);
  const openOtherFlow = useOpenOtherFlow();
  const dialogOpen = creating || openOtherFlow.state !== null;
  const { value: status } = useLiveRead(['transfer'], (signal) => api.vaultTransferStatus(signal), [], { enabled: !dialogOpen });
  const [problem, setProblem] = useState<string | null>(null);
  const current = status?.vaultPath ?? vaultPath;
  const unavailable = status?.relocationUnavailable ?? null;
  const running = switchesVault(status) && isTransferRunning(status);

  async function reveal(): Promise<void> {
    setProblem(null);
    try { await desktop?.revealVault(); } catch (error) { setProblem(errorText(error, '無法開啟資料夾。')); }
  }

  async function openOther(): Promise<void> {
    setProblem(null);
    if (!desktop) { openOtherFlow.openInput(); return; }
    try {
      const source = await desktop.chooseVault((await api.getVaultSetup()).newVault.location);
      if (source) void openOtherFlow.open(source, true);
    } catch (error) {
      setProblem(`無法開啟資料夾選擇視窗：${errorText(error, '請稍後再試。')}`);
    }
  }

  const closeCreate = (switched: boolean) => {
    setCreating(false);
    if (switched) window.location.reload();
  };

  const closeOpenOther = (switched: boolean) => {
    openOtherFlow.close();
    if (switched) window.location.reload();
  };

  return <section className="settings-section" data-testid="settings-vault">
    <h2>知識庫</h2>
    <code className="setting-path" data-testid="vault-path">{current}</code>
    {counts ? <p className="hint" data-testid="vault-counts" data-documents={counts.documents} data-sources={counts.sources}>{counts.documents} 份文件・{counts.sources} 個訂閱</p> : null}
    <div className="settings-line vault-actions" data-testid="vault-actions">
      <div className="vault-action-group">
        <button type="button" className="button" disabled={!!unavailable || running} onClick={() => setCreating(true)}
          data-testid="vault-create">建立新的知識庫…</button>
        <button type="button" className="button" disabled={!!unavailable || running} onClick={() => void openOther()}
          data-testid="vault-open-other">開啟既有知識庫…</button>
        {desktop ? <button type="button" className="button" onClick={() => void reveal()} data-testid="vault-reveal">{revealLabel(desktop.platform)}</button> : null}
      </div>
      <div className="vault-action-group vault-actions-secondary">
        {current ? <ExchangeActions onNotice={onNotice} /> : null}
      </div>
    </div>
    {unavailable ? <p className="hint" data-testid="vault-relocation-unavailable">{unavailable.message}</p> : null}
    {running && !dialogOpen ? <p className="transfer-progress vault-switching" role="status" data-testid="vault-switching">
      <span className="spinner" aria-hidden="true" />{status.message}</p> : null}
    {problem ? <p className="add-problem" role="alert">{problem}</p> : null}
    {current ? <TrashRetention vaultPath={current} /> : null}
    {openOtherFlow.state && current ? <OpenOtherDialog state={openOtherFlow.state} onOpen={(path) => openOtherFlow.open(path, false)} onClose={closeOpenOther} /> : null}
    {creating && current ? <CreateDialog onClose={closeCreate} /> : null}
  </section>;
}

type CompletedRelocation = { vaultPath: string; result: RelocationResult };

type RelocationOutcome =
  | { phase: 'done'; outcome: CompletedRelocation }
  | { phase: 'failed'; failure: string }
  | { phase: 'input'; failure: string };

async function runRelocation(request: () => Promise<TransferStatus>, signal: AbortSignal): Promise<RelocationOutcome | null> {
  const aborted = () => signal.aborted;
  try {
    await request();
    if (aborted()) return null;
    const settled = relocationOutcome(await followTransfer(signal));
    if (aborted()) return null;
    if (settled.phase === 'done') return { phase: 'done', outcome: { vaultPath: settled.vaultPath, result: settled.result } };
    return { phase: 'failed', failure: settled.message };
  } catch (error) {
    if (aborted()) return null;
    return { phase: 'input', failure: errorText(error, '操作失敗，請稍後再試。') };
  }
}

type RelocationState =
  | { phase: 'input'; failure: string | null }
  | { phase: 'running' }
  | { phase: 'done'; outcome: CompletedRelocation }
  | { phase: 'failed'; failure: string };

function useRelocation() {
  const [state, setState] = useState<RelocationState>({ phase: 'input', failure: null });
  const progress = useTransferProgress(state.phase === 'running');
  const untilUnmount = useUnmountSignal();

  function setInputFailure(failure: string | null): void {
    setState({ phase: 'input', failure });
  }

  async function start(request: () => Promise<TransferStatus>): Promise<void> {
    const signal = untilUnmount();
    setState({ phase: 'running' });
    const outcome = await runRelocation(request, signal);
    if (outcome) setState(outcome);
  }
  return { state, progress, start, setInputFailure };
}

type OpenOtherState =
  | { phase: 'input'; chosen: boolean; failure: string | null }
  | { phase: 'inspecting'; chosen: boolean }
  | { phase: 'running' }
  | { phase: 'done'; outcome: CompletedRelocation }
  | { phase: 'failed'; failure: string };

function useOpenOtherFlow() {
  const [state, setState] = useState<OpenOtherState | null>(null);
  const signal = useDialogSignal();

  function openInput(): void {
    signal.stop();
    setState({ phase: 'input', chosen: false, failure: null });
  }

  function close(): void {
    signal.stop();
    setState(null);
  }

  async function open(path: string, chosen: boolean): Promise<void> {
    const currentSignal = signal.begin();
    setState({ phase: 'inspecting', chosen });
    let targetPath: string;
    try {
      const inspection = await api.inspectVault(path);
      if (currentSignal.aborted) return;
      if (inspection.kind !== 'existing') {
        setState({
          phase: 'input',
          chosen,
          failure: inspection.kind === 'empty' ? `「${fileName(inspection.path)}」不是 XR Collector 知識庫。` : inspection.reason,
        });
        return;
      }
      targetPath = inspection.path;
    } catch (error) {
      if (currentSignal.aborted) return;
      setState({ phase: 'input', chosen, failure: errorText(error, '無法檢查這個資料夾。') });
      return;
    }
    setState({ phase: 'running' });
    const outcome = await runRelocation(() => api.openOtherVault(targetPath), currentSignal);
    if (!outcome) return;
    setState(outcome.phase === 'input' ? { phase: 'input', chosen, failure: outcome.failure } : outcome);
  }

  return { state, openInput, open, close };
}

function SwitchOutcome({ outcome, done, testId }: { outcome: CompletedRelocation; done: string; testId: string }) {
  const { result } = outcome;
  return <>
    <p className="transfer-done" role="status">{done}</p>
    <code className="setting-path" data-testid={testId}>{outcome.vaultPath}</code>
    <p>原知識庫保留在 <code>{result.previousVaultPath}</code>。{result.interruptedJobs ? `它的 ${result.interruptedJobs} 個收集工作已暫停，回到原知識庫時接續。` : ''}</p>
    {result.resumedJobs ? <p>這個知識庫有 {result.resumedJobs} 個收集工作接續。</p> : null}
  </>;
}

type NewVaultForm = { loaded: false } | { loaded: true; name: string; location: string };

function CreateDialog({ onClose }: { onClose: (switched: boolean) => void }) {
  const desktop = window.xrCollectorDesktop;
  const defaults = useRead((signal) => api.getVaultSetup(signal), []);
  const [edited, setForm] = useState<{ name: string; location: string } | null>(null);
  const form: NewVaultForm = edited ? { loaded: true, ...edited }
    : defaults.value ? { loaded: true, name: defaults.value.newVault.name, location: defaults.value.newVault.location } : { loaded: false };
  const { check, checking } = useNewVaultCheck(form.loaded ? form.location : '', form.loaded ? form.name : '', form.loaded);
  const { state, progress, start, setInputFailure } = useRelocation();
  const stateFailure = 'failure' in state ? state.failure : null;
  const failure = stateFailure ?? (defaults.error ? errorText(defaults.error, '無法讀取預設位置。') : null);

  const setName = (name: string) => { setInputFailure(null); if (form.loaded) setForm({ name, location: form.location }); };
  const setLocation = (location: string) => { setInputFailure(null); if (form.loaded) setForm({ name: form.name, location }); };

  async function chooseLocation(): Promise<void> {
    try {
      const chosen = await desktop?.chooseVaultLocation(form.loaded ? form.location : undefined);
      if (chosen) setLocation(chosen);
    } catch (error) {
      setInputFailure(`無法開啟資料夾選擇視窗：${errorText(error, '請稍後再試。')}`);
    }
  }

  return <Modal title="建立新的知識庫" {...(state.phase === 'input' ? { width: 'form' as const } : {})} busy={state.phase === 'running'} onDismiss={() => onClose(state.phase === 'done')} testId="create-vault-dialog">
    {state.phase === 'input' && form.loaded
      ? <NewVaultFields name={form.name} location={form.location} check={check} checking={checking} busy={false}
        onName={setName} onLocation={setLocation} {...(desktop ? { onChooseLocation: () => void chooseLocation() } : {})} />
      : null}
    {state.phase === 'running' ? <Progress progress={progress} fallback="正在建立知識庫…" /> : null}
    {state.phase === 'done' ? <SwitchOutcome outcome={state.outcome} done="已建立並開啟知識庫。" testId="create-vault-result-path" /> : null}
    {failureNotInPreview(failure, state.phase === 'input' ? check : null) ? <p className="add-problem" role="alert" data-testid="create-vault-failure">{failure}</p> : null}
    <div className="dialog-actions">
      {state.phase === 'input' ? <>
        <button type="button" className="button" onClick={() => onClose(false)}>取消</button>
        <button type="button" className="button primary" disabled={!form.loaded}
          onClick={() => { if (form.loaded) void start(() => api.createVault(form.location, form.name)); }} data-testid="create-vault-confirm">建立</button>
      </> : null}
      {state.phase === 'done' || state.phase === 'failed'
        ? <button type="button" className="button primary" onClick={() => onClose(state.phase === 'done')} data-testid="transfer-close">{state.phase === 'done' ? '完成' : '關閉'}</button>
        : null}
    </div>
  </Modal>;
}

function OpenOtherDialog({ state, onOpen, onClose }: {
  state: OpenOtherState;
  onOpen: (path: string) => Promise<void>;
  onClose: (switched: boolean) => void;
}) {
  const [source, setSource] = useState('');
  const progress = useTransferProgress(state.phase === 'running');
  const typing = (state.phase === 'input' || state.phase === 'inspecting') && !state.chosen;
  const looking = state.phase === 'inspecting';
  const failure = 'failure' in state ? state.failure : null;

  return <Modal title="開啟既有知識庫" {...(typing ? { width: 'form' as const } : {})} busy={state.phase === 'running'} onDismiss={() => onClose(state.phase === 'done')} testId="open-vault-dialog">
    {typing ? <PathField label="知識庫資料夾" value={source} onChange={setSource} testId="open-vault-path" /> : null}
    {state.phase === 'inspecting' && state.chosen ? <p>正在檢查…</p> : null}
    {state.phase === 'running' ? <Progress progress={progress} fallback="正在開啟知識庫…" /> : null}
    {state.phase === 'done' ? <SwitchOutcome outcome={state.outcome} done="已開啟知識庫。" testId="open-vault-result-path" /> : null}
    {failure ? <p className="add-problem" role="alert" data-testid="open-vault-failure">{failure}</p> : null}
    <div className="dialog-actions">
      {typing ? <>
        <button type="button" className="button" onClick={() => onClose(false)}>取消</button>
        <button type="button" className="button primary" disabled={!source.trim() || looking} onClick={() => void onOpen(source.trim())} data-testid="open-vault-confirm">開啟</button>
      </> : null}
      {(state.phase === 'input' || state.phase === 'inspecting') && state.chosen ? <button type="button" className="button" onClick={() => onClose(false)}>關閉</button> : null}
      {state.phase === 'done' || state.phase === 'failed'
        ? <button type="button" className="button primary" onClick={() => onClose(state.phase === 'done')} data-testid="transfer-close">{state.phase === 'done' ? '完成' : '關閉'}</button>
        : null}
    </div>
  </Modal>;
}
