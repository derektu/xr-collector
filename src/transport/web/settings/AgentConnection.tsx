import { useState } from 'react';
import { api } from '../api/api-client.js';
import type { AgentConnectionStatus, AgentPortSetting } from '../../../shared/api/device-types.js';
import { errorText } from '../../../shared/lib/errors.js';
import { AgentConnectionHelp } from './AgentConnectionHelp.js';
import { CopyButton } from './CopyButton.js';
import { showModalOnMount } from '../infra/dialog.js';
import { useRead } from '../infra/use-read.js';

const UNEXPECTED_ERROR = '發生未預期的錯誤。';

export function AgentConnection() {
  const read = useRead((signal) => api.getAgentConnectionStatus(signal), []);
  const [saved, setStatus] = useState<AgentConnectionStatus | null>(null);
  const status = saved ?? read.value;
  const [chosenMessage, setSummaryMessage] = useState<{ text: string; error: boolean }>();
  const summaryMessage = chosenMessage ?? (read.error ? { text: errorText(read.error, UNEXPECTED_ERROR), error: true } : undefined);
  const [dialogMessage, setDialogMessage] = useState<{ text: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [mode, setMode] = useState<'auto' | 'fixed'>('auto');
  const [port, setPort] = useState('7222');
  const available = status?.state === 'available';
  function resetDraft(current = status): void {
    if (!current) return;
    setMode(current.configured.mode);
    setPort(String(current.configured.mode === 'fixed'
      ? current.configured.port
      : current.state === 'available' ? current.activePort : 7222));
    setConfirmReset(false);
    setDialogMessage(undefined);
  }
  function openDialog(): void { resetDraft(); setDialogOpen(true); }
  function hideDialog(dialog: HTMLDialogElement | null): void { dialog?.close(); setDialogOpen(false); }
  function closeDialog(dialog: HTMLDialogElement | null): void { resetDraft(); hideDialog(dialog); }
  async function download(): Promise<void> {
    try { const blob = await api.downloadAgentSkill(); const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'xr-collector-agent.zip'; anchor.click(); URL.revokeObjectURL(url); setSummaryMessage({ text: 'Skill 下載已開始。', error: false }); }
    catch (failure) { setSummaryMessage({ text: errorText(failure, UNEXPECTED_ERROR), error: true }); }
  }
  async function save(dialog: HTMLDialogElement | null): Promise<void> {
    const next: AgentPortSetting = mode === 'auto' ? { mode: 'auto' } : { mode: 'fixed', port: Number(port) };
    setBusy(true); setDialogMessage(undefined);
    try { const saved = await api.setAgentPort(next); setStatus(saved); resetDraft(saved); hideDialog(dialog); }
    catch (failure) { setDialogMessage({ text: errorText(failure, UNEXPECTED_ERROR), error: true }); }
    finally { setBusy(false); }
  }
  async function reset(): Promise<void> {
    setBusy(true); setDialogMessage(undefined);
    try { await api.resetAgentKey(); setConfirmReset(false); setDialogMessage({ text: '連線金鑰已重設，請重新下載或複製連線資料。', error: false }); }
    catch (failure) { setDialogMessage({ text: errorText(failure, UNEXPECTED_ERROR), error: true }); }
    finally { setBusy(false); }
  }
  const stateLabel = !status ? '讀取中' : available ? '可連線' : '無法連線';
  return <section className="settings-section agent-connection" data-testid="settings-agent-connection">
    <div className="agent-summary"><div className="agent-info">
      <div className="agent-heading"><h2>AI 助理連線</h2><AgentConnectionHelp /><span className={`agent-state ${available ? 'ready' : status ? 'error' : ''}`}>{stateLabel}</span></div>
      {status?.state === 'available' ? <code className="setting-path" data-testid="agent-active-url">{status.activeUrl}</code> : null}
    </div>
    <div className="settings-line agent-actions">
      <button className="button primary" type="button" disabled={!available} onClick={() => void download()}>下載 Skill</button>
      <CopyButton label="複製連線資料" text={async () => JSON.stringify(await api.agentConnection(), null, 2)} disabled={!available}
        onCopied={() => setSummaryMessage(undefined)} onFailed={(failure) => setSummaryMessage({ text: errorText(failure, UNEXPECTED_ERROR), error: true })} testId="agent-copy" />
      <button className="button" type="button" onClick={openDialog}>連線設定…</button>
    </div></div>
    {!status || !available ? <p className={!status ? 'setting-message' : 'setting-message error'}>{status?.message ?? '正在讀取連線狀態…'}</p> : null}
    {status?.restartRequired ? <p className="agent-restart" data-testid="agent-restart-required">設定已保存，重新啟動 XR Collector 後套用；目前連線保持不變。重啟後請重新下載 Skill 或複製連線資料。</p> : null}
    {summaryMessage ? <p className={summaryMessage.error ? 'setting-message error' : 'setting-message'} role={summaryMessage.error ? 'alert' : 'status'}>{summaryMessage.text}</p> : null}
    {dialogOpen ? <dialog className="confirm-dialog agent-dialog" ref={showModalOnMount} aria-labelledby="agent-dialog-title" onCancel={(event) => { event.preventDefault(); if (!busy) closeDialog(event.currentTarget); }}>
      <h2 id="agent-dialog-title">AI 助理連線設定</h2>
      <fieldset className="choice-list"><legend className="visually-hidden">連線埠</legend>
        <label className="choice"><input type="radio" checked={mode === 'auto'} onChange={() => setMode('auto')} />自動選擇可用連線埠</label>
        <label className="choice"><input type="radio" checked={mode === 'fixed'} onChange={() => setMode('fixed')} />固定連線埠
          <input className="agent-port-input" type="number" min="1" max="65535" value={port} disabled={mode !== 'fixed'} onChange={(event) => setPort(event.target.value)} /></label>
      </fieldset>
      <p className="hint">連線埠變更會在下次啟動套用，不會中斷目前的工作。</p>
      {dialogMessage ? <p className={dialogMessage.error ? 'setting-message error' : 'setting-message'} role={dialogMessage.error ? 'alert' : 'status'} data-testid="agent-dialog-message">{dialogMessage.text}</p> : null}
      {confirmReset ? <div className="agent-reset-confirm" role="alertdialog" aria-labelledby="agent-reset-title">
        <h3 id="agent-reset-title">確定要重設連線金鑰？</h3>
        <p>目前使用這把金鑰的 Agent 會立即無法連線；已接受的工作不會停止。</p>
        <div className="dialog-actions"><button className="button" type="button" disabled={busy} onClick={() => setConfirmReset(false)}>取消</button>
          <button className="button danger-button" type="button" disabled={busy} onClick={() => void reset()}>確認重設</button></div>
      </div> : <button className="button danger-button" type="button" disabled={busy || !available} onClick={() => setConfirmReset(true)}>重設連線金鑰</button>}
      <div className="dialog-actions"><button className="button" type="button" disabled={busy} onClick={(event) => closeDialog(event.currentTarget.closest('dialog'))}>取消</button><button className="button primary" type="button" disabled={busy} onClick={(event) => void save(event.currentTarget.closest('dialog'))}>保存設定</button></div>
    </dialog> : null}
  </section>;
}
