import { useState } from 'react';
import { TRASH_RETENTION_DAYS, isTrashRetentionDays, type TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { useRead } from '../infra/use-read.js';

export function TrashRetention({ vaultPath }: { vaultPath: string }) {
  const read = useRead((signal) => api.trashRetention(signal), [vaultPath]);
  const [chosen, setChosen] = useState<{ vaultPath: string; days: TrashRetentionDays } | null>(null);
  const [savingVault, setSavingVault] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ vaultPath: string; message: string } | null>(null);
  const days = chosen?.vaultPath === vaultPath ? chosen.days : read.pending ? null : read.value;
  const readError = read.pending ? null : read.error;
  const saving = savingVault === vaultPath;
  const activeFailure = failure?.vaultPath === vaultPath ? failure.message : null;

  function change(value: number): void {
    if (!isTrashRetentionDays(value)) return;
    const requestedVault = vaultPath;
    const previous = chosen?.vaultPath === requestedVault ? chosen : null;
    setChosen({ vaultPath: requestedVault, days: value });
    setSavingVault(requestedVault);
    setFailure(null);
    api.setTrashRetention(value).then(() => {
      setSavingVault((current) => (current === requestedVault ? null : current));
    }, (error: unknown) => {
      setChosen((current) => (current?.vaultPath === requestedVault ? previous : current));
      setSavingVault((current) => (current === requestedVault ? null : current));
      setFailure({ vaultPath: requestedVault, message: errorText(error, '無法儲存，請稍後再試。') });
    });
  }

  return <>
    <div className="trash-retention" data-testid="trash-retention" data-days={days ?? undefined}>
      <label htmlFor="trash-retention-days">垃圾桶保留</label>
      <span className="source-select">
        <select id="trash-retention-days" value={days ?? ''} disabled={days === null || saving}
          onChange={(event) => change(Number(event.target.value))} data-testid="trash-retention-days">
          {days === null ? <option value="" /> : null}
          {TRASH_RETENTION_DAYS.map((value) => <option key={value} value={value}>{value} 天</option>)}
        </select>
      </span>
    </div>
    {activeFailure || readError ? <p className="setting-message error" role="alert">{activeFailure ?? errorText(readError, '無法讀取。')}</p> : null}
  </>;
}
