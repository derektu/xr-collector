import { useState } from 'react';
import type { DocumentMetadata } from '../../../shared/documents/document-types.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { showModalOnMount } from '../infra/dialog.js';

type Purge = { kind: 'document'; document: Pick<DocumentMetadata, 'id' | 'title'> } | { kind: 'all'; count: number };

export function ConfirmPurge({ purge, onCancel, onPurged }: {
  purge: Purge;
  onCancel: () => void;
  onPurged: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function confirm(): Promise<void> {
    setBusy(true);
    setFailure(null);
    try {
      if (purge.kind === 'document') {
        await api.purgeDocument(purge.document.id);
        onPurged(`已永久刪除「${purge.document.title}」。`);
      } else {
        await api.emptyTrash();
        onPurged('已清空垃圾桶。');
      }
    } catch (error) {
      setFailure(errorText(error, '無法刪除，請稍後再試。'));
      setBusy(false);
    }
  }

  const title = purge.kind === 'document' ? `永久刪除「${purge.document.title}」？` : `清空垃圾桶（${purge.count} 份文件）？`;
  const action = purge.kind === 'document' ? '永久刪除' : '清空';
  return <dialog ref={showModalOnMount} className="confirm-dialog" aria-labelledby="confirm-purge-title" data-testid="confirm-purge"
    data-kind={purge.kind} data-count={purge.kind === 'all' ? purge.count : 1} onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}>
    <h2 id="confirm-purge-title">{title}</h2>
    {failure ? <p className="add-problem" role="alert">{failure}</p> : null}
    <div className="dialog-actions">
      <button type="button" className="button" disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="button danger" disabled={busy} onClick={() => void confirm()}>{action}</button>
    </div>
  </dialog>;
}
