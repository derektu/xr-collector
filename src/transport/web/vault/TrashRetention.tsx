import { useState } from 'react';
import { TRASH_RETENTION_DAYS, isTrashRetentionDays, type TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import { api } from '../api/api-client.js';
import { useRead } from '../infra/use-read.js';

export function TrashRetention() {
  const read = useRead((signal) => api.trashRetention(signal), []);
  const [chosen, setChosen] = useState<TrashRetentionDays | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const days = chosen ?? read.value;

  function change(value: number): void {
    if (!isTrashRetentionDays(value)) return;
    const previous = days;
    setChosen(value);
    setSaving(true);
    setFailure(null);
    api.setTrashRetention(value).then(() => setSaving(false), (error: unknown) => {
      setChosen(previous);
      setSaving(false);
      setFailure(error instanceof Error ? error.message : '無法儲存，請稍後再試。');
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
    {failure || read.error ? <p className="setting-message error" role="alert">{failure ?? (read.error instanceof Error ? read.error.message : '無法讀取。')}</p> : null}
  </>;
}
