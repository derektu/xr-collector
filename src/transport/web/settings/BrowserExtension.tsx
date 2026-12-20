import { useState } from 'react';
import type { ExtensionStatus } from '../../../shared/api/device-types.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { showModalOnMount } from '../infra/dialog.js';
import { useRead } from '../infra/use-read.js';
import { CopyButton } from './CopyButton.js';

type Open = 'steps' | 'reset';
type Notice = { text: string; error: boolean };

const UNEXPECTED_ERROR = '發生未預期的錯誤。';

export function BrowserExtension() {
  const read = useRead((signal) => api.extensionStatus(signal), []);
  const [saved, setSaved] = useState<ExtensionStatus | null>(null);
  const status = saved ?? read.value;
  const [open, setOpen] = useState<Open | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const available = status?.state === 'available';
  const pastesPath = navigator.platform.startsWith('Mac') ? '按 ⌘⇧G 貼上路徑，選取資料夾' : '貼上路徑，按「選擇資料夾」';
  const shownMessage = notice ?? (read.error ? { text: errorText(read.error, UNEXPECTED_ERROR), error: true } : null);

  function close(): void { setOpen(null); setProblem(null); }

  async function connectionText(): Promise<string> { return JSON.stringify(await api.extensionConnection(), null, 2); }

  async function reset(): Promise<void> {
    setBusy(true); setProblem(null);
    try {
      setSaved(await api.resetExtensionKey());
      setNotice({ text: '金鑰已重設。', error: false });
      setOpen(null);
    } catch (error) {
      setProblem(errorText(error, UNEXPECTED_ERROR));
    } finally { setBusy(false); }
  }

  return <section className="settings-section agent-connection" data-testid="settings-extension" data-state={status?.state}>
    <div className="agent-summary"><div className="agent-info">
      <div className="agent-heading"><h2>瀏覽器擴充功能</h2>
        <span className={`agent-state ${available ? 'ready' : status ? 'error' : ''}`}>{!status ? '讀取中' : available ? '可連線' : '無法連線'}</span></div>
    </div>
    <div className="settings-line agent-actions">
      <button className="button primary" type="button" disabled={!status?.folder} onClick={() => setOpen('steps')} data-testid="extension-install">安裝 Extension…</button>
      <CopyButton label="複製連線資料" text={connectionText} disabled={!available} testId="extension-copy"
        onCopied={() => setNotice(null)} onFailed={(error) => setNotice({ text: errorText(error, UNEXPECTED_ERROR), error: true })} />
      <button className="button" type="button" disabled={!available} onClick={() => setOpen('reset')} data-testid="extension-reset">重設金鑰…</button>
    </div></div>
    {status && !available ? <p className="setting-message error">{status.message}</p> : null}
    {status && !status.folder ? <p className="setting-message error">無法準備 Extension。</p> : null}
    {shownMessage ? <p className={shownMessage.error ? 'setting-message error' : 'setting-message'} role="status" data-testid="extension-notice">{shownMessage.text}</p> : null}
    {open === 'steps' && status?.folder ? <dialog className="confirm-dialog extension-steps" ref={showModalOnMount} aria-labelledby="extension-steps-title"
      data-testid="extension-steps" onCancel={(event) => { event.preventDefault(); close(); }}>
      <h2 id="extension-steps-title">安裝 Extension</h2>
      <div className="extension-folder">
        <code className="setting-path" data-testid="extension-folder">{status.folder}</code>
        <CopyButton label="複製路徑" text={async () => status.folder ?? ''} disabled={false} initialFocus testId="extension-copy-path"
          onCopied={() => setProblem(null)} onFailed={(error) => setProblem(errorText(error, UNEXPECTED_ERROR))} />
      </div>
      <div className="extension-browsers">
        <div><h3>Chrome</h3><ol>
          <li>網址列輸入 <code>chrome://extensions</code></li><li>開啟右上角「開發人員模式」</li><li>按「載入未封裝項目」</li><li>{pastesPath}</li>
        </ol></div>
        <div><h3>Edge</h3><ol>
          <li>網址列輸入 <code>edge://extensions</code></li><li>開啟左側「開發人員模式」</li><li>按「載入解壓縮」</li><li>{pastesPath}</li>
        </ol></div>
      </div>
      <p>裝好後，按「複製連線資料」貼到 Extension。</p>
      {problem ? <p className="add-problem" role="alert">{problem}</p> : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={close}>關閉</button>
        <CopyButton label="複製連線資料" text={connectionText} disabled={!available} primary testId="extension-steps-copy"
          onCopied={() => setProblem(null)} onFailed={(error) => setProblem(errorText(error, UNEXPECTED_ERROR))} />
      </div>
    </dialog> : null}
    {open === 'reset' ? <dialog className="confirm-dialog" ref={showModalOnMount} aria-labelledby="extension-reset-title" data-testid="extension-reset-dialog"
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
