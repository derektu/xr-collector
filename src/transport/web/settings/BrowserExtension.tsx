import { useState } from 'react';
import type { ExtensionStatus } from '../../../shared/api/device-types.js';
import { api } from '../api/api-client.js';
import { showModalOnMount } from '../infra/dialog.js';
import { useRead } from '../infra/use-read.js';
import { PathField } from '../vault/VaultExchange.js';
import { CopyButton } from './CopyButton.js';

type Open = { kind: 'folder'; folder: string } | { kind: 'steps' } | { kind: 'reset' };
type Notice = { text: string; error: boolean };

function errorText(error: unknown): string { return error instanceof Error && error.message ? error.message : '發生未預期的錯誤。'; }

export function BrowserExtension() {
  const read = useRead(() => api.extensionStatus(), []);
  const [saved, setSaved] = useState<ExtensionStatus | null>(null);
  const status = saved ?? read.value;
  const [open, setOpen] = useState<Open | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const available = status?.state === 'available';
  const shownMessage = notice ?? (read.error ? { text: errorText(read.error), error: true } : null);

  function close(): void { setOpen(null); setProblem(null); }

  async function connectionText(): Promise<string> { return JSON.stringify(await api.extensionConnection(), null, 2); }

  async function install(folder: string): Promise<void> {
    setBusy(true); setProblem(null);
    try {
      setSaved(await api.installExtension(folder));
      setNotice(null);
      setOpen({ kind: 'steps' });
    } catch (error) {
      if (open?.kind === 'folder') setProblem(errorText(error));
      else setNotice({ text: errorText(error), error: true });
    } finally { setBusy(false); }
  }

  async function chooseFolder(): Promise<void> {
    if (!status) return;
    const start = status.installFolder ?? status.defaultFolder;
    const desktop = window.xrCollectorDesktop;
    if (!desktop) { setOpen({ kind: 'folder', folder: start }); return; }
    try {
      const folder = await desktop.chooseExtensionFolder(start);
      if (folder) await install(folder);
    } catch (error) {
      setNotice({ text: `無法開啟資料夾選擇視窗：${errorText(error)}`, error: true });
    }
  }

  async function reset(): Promise<void> {
    setBusy(true); setProblem(null);
    try {
      setSaved(await api.resetExtensionKey());
      setNotice({ text: '金鑰已重設。', error: false });
      setOpen(null);
    } catch (error) {
      setProblem(errorText(error));
    } finally { setBusy(false); }
  }

  return <section className="settings-section agent-connection" data-testid="settings-extension" data-state={status?.state}>
    <div className="agent-summary"><div className="agent-info">
      <div className="agent-heading"><h2>瀏覽器擴充功能</h2>
        <span className={`agent-state ${available ? 'ready' : status ? 'error' : ''}`}>{!status ? '讀取中' : available ? '可連線' : '無法連線'}</span></div>
      {status?.installFolder ? <code className="setting-path" data-testid="extension-folder">{status.installFolder}</code> : null}
    </div>
    <div className="settings-line agent-actions">
      <button className="button primary" type="button" disabled={!status || busy} onClick={() => void chooseFolder()} data-testid="extension-install">安裝 Extension…</button>
      <CopyButton label="複製連線資料" text={connectionText} disabled={!available} testId="extension-copy"
        onCopied={() => setNotice(null)} onFailed={(error) => setNotice({ text: errorText(error), error: true })} />
      <button className="button" type="button" disabled={!available} onClick={() => setOpen({ kind: 'reset' })} data-testid="extension-reset">重設金鑰…</button>
    </div></div>
    {status && !available ? <p className="setting-message error">{status.message}</p> : null}
    {shownMessage ? <p className={shownMessage.error ? 'setting-message error' : 'setting-message'} role="status" data-testid="extension-notice">{shownMessage.text}</p> : null}
    {open?.kind === 'folder' ? <dialog className="confirm-dialog" ref={showModalOnMount} aria-labelledby="extension-folder-title" data-testid="extension-folder-dialog"
      onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
      <h2 id="extension-folder-title">安裝 Extension</h2>
      <PathField label="資料夾" value={open.folder} onChange={(folder) => setOpen({ kind: 'folder', folder })} testId="extension-folder-path" />
      {problem ? <p className="add-problem" role="alert">{problem}</p> : null}
      <div className="dialog-actions">
        <button className="button" type="button" disabled={busy} onClick={close}>取消</button>
        <button className="button primary" type="button" disabled={busy || !open.folder.trim()} onClick={() => void install(open.folder.trim())}
          data-testid="extension-folder-confirm">安裝</button>
      </div>
    </dialog> : null}
    {open?.kind === 'steps' && status?.installFolder ? <dialog className="confirm-dialog extension-steps" ref={showModalOnMount} aria-labelledby="extension-steps-title"
      data-testid="extension-steps" onCancel={(event) => { event.preventDefault(); close(); }}>
      <h2 id="extension-steps-title">Extension 已放到資料夾</h2>
      <code className="setting-path">{status.installFolder}</code>
      <div className="extension-browsers">
        <div><h3>Chrome</h3><ol>
          <li>網址列輸入 <code>chrome://extensions</code></li><li>開啟右上角「開發人員模式」</li><li>按「載入未封裝項目」，選上面的資料夾</li>
        </ol></div>
        <div><h3>Edge</h3><ol>
          <li>網址列輸入 <code>edge://extensions</code></li><li>開啟左側「開發人員模式」</li><li>按「載入解壓縮」，選上面的資料夾</li>
        </ol></div>
      </div>
      <p>裝好後，按「複製連線資料」貼到 Extension。</p>
      {problem ? <p className="add-problem" role="alert">{problem}</p> : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={close}>關閉</button>
        <CopyButton label="複製連線資料" text={connectionText} disabled={!available} primary initialFocus testId="extension-steps-copy"
          onCopied={() => setProblem(null)} onFailed={(error) => setProblem(errorText(error))} />
      </div>
    </dialog> : null}
    {open?.kind === 'reset' ? <dialog className="confirm-dialog" ref={showModalOnMount} aria-labelledby="extension-reset-title" data-testid="extension-reset-dialog"
      onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
      <h2 id="extension-reset-title">重設 Extension 金鑰？</h2>
      <p>已設定的 Extension 會立即無法連線，要重新貼上連線資料。</p>
      {problem ? <p className="add-problem" role="alert">{problem}</p> : null}
      <div className="dialog-actions">
        <button className="button" type="button" disabled={busy} onClick={close}>取消</button>
        <button className="button danger" type="button" disabled={busy} onClick={() => void reset()} data-testid="extension-reset-confirm">確認重設</button>
      </div>
    </dialog> : null}
  </section>;
}
