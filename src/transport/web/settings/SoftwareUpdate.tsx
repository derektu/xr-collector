import { useState } from 'react';
import type { DeviceUpdateStatus, UpdateOffer } from '../../../shared/api/update-types.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { updateMessageTone } from './update-presentation.js';

function downloadTarget(status: DeviceUpdateStatus | null): { offer: UpdateOffer; newer: boolean } | null {
  if (!status?.installerAvailable) return null;
  switch (status.phase) {
    case 'available':
      return { offer: status.offer, newer: false };
    case 'ready':
      return status.offer && status.offer.version !== status.ready.version ? { offer: status.offer, newer: true } : null;
    case 'error':
      return status.offer ? { offer: status.offer, newer: false } : null;
    case 'idle':
    case 'up_to_date':
    case 'checking':
    case 'downloading':
    case 'installing':
      return null;
  }
}

const CHECK_BUTTON_LABEL: Readonly<Record<DeviceUpdateStatus['phase'], string | null>> = {
  idle: '檢查更新',
  up_to_date: '檢查更新',
  ready: '檢查更新',
  error: '重新檢查',
  checking: null,
  available: null,
  downloading: null,
  installing: null,
};

export function SoftwareUpdate({ status, onStatus }: { status: DeviceUpdateStatus | null; onStatus: (status: DeviceUpdateStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const action = async (work: () => Promise<DeviceUpdateStatus>) => {
    setBusy(true); setError(undefined);
    try { onStatus(await work()); }
    catch (problem) { setError(errorText(problem, '無法完成更新操作。')); }
    finally { setBusy(false); }
  };
  const download = downloadTarget(status);
  const applyReady = status?.installerAvailable && status.phase === 'ready' ? status.ready : null;
  const progress = status?.phase === 'downloading' && status.progress.total > 0 ? status.progress : null;
  const attemptProblem = status?.lastAttempt?.outcome === 'incomplete' ? status.lastAttempt : null;
  const checkLabel = status ? CHECK_BUTTON_LABEL[status.phase] : null;
  return <div className="software-update" id="software-update" data-testid="software-update">
    <div className="software-update-line">
      <span className={`update-state ${status ? updateMessageTone(status) : 'plain'}`} data-testid="update-message" data-phase={status?.phase}>{status?.message ?? '正在讀取更新狀態…'}</span>
      <div className="software-update-actions">
        {download ? <button type="button" className="button primary" data-testid="update-download"
          disabled={busy} onClick={() => void action(() => api.downloadUpdate(download.offer.version))}>
          {download.newer ? `下載 ${download.offer.version}` : '下載更新'}</button> : null}
        {status?.phase === 'downloading' ? <button type="button" className="button" data-testid="update-cancel"
          onClick={() => void action(() => api.cancelUpdate())}>取消下載</button> : null}
        {applyReady ? <button type="button" className="button primary" data-testid="update-apply" disabled={busy}
          onClick={() => void action(() => api.applyUpdate(applyReady.version))}>重新啟動以安裝</button> : null}
        {checkLabel ? <button type="button" className="button" data-testid="update-check"
          disabled={busy} onClick={() => void action(() => api.checkForUpdate())}>{checkLabel}</button> : null}
      </div>
    </div>
    {progress ? <progress max={progress.total} value={progress.transferred} aria-label="更新下載進度" /> : null}
    {attemptProblem ? <p className="setting-message error" role="alert" data-testid="update-attempt-problem">{attemptProblem.message}</p> : null}
    {error ? <p className="setting-message error" role="alert">{error}</p> : null}
  </div>;
}
