import { useState } from 'react';
import type { SavedDocument, TrashedDocument } from '../../../shared/documents/document-types.js';
import { api } from '../api/api-client.js';
import { ApiError } from '../api/api-error.js';
import { ConfirmDeleteDocument } from './ConfirmDeleteDocument.js';
import { ConfirmPurge } from './ConfirmPurge.js';
import { collectedLabel, deletedLabel, publishedLabel, sourceUrlOfDocumentId, subtitleLabel } from './document-presentation.js';
import { Icon } from '../shell/icons.js';
import { MarkdownBody } from './MarkdownBody.js';
import { sourcePath } from '../sources/source-presentation.js';
import { readUntil } from '../api/read-until.js';
import { useUnmountSignal } from '../infra/lifecycle.js';
import { changeHub, useChangeRead, useChanges } from '../infra/use-changes.js';
import { useSourceDeclarations } from '../sources/source-declarations.js';

type ReaderState =
  | { kind: 'loading' }
  | { kind: 'ready'; document: SavedDocument }
  | { kind: 'trashed'; document: TrashedDocument }
  | { kind: 'missing' }
  | { kind: 'deleted' }
  | { kind: 'error'; message: string };

type Recollect = { kind: 'idle' } | { kind: 'running' } | { kind: 'failed'; message: string };

type StatusChange = { kind: 'idle' } | { kind: 'running' } | { kind: 'failed'; message: string };

export function Reader({ id, backLabel, onBack, onTrashed, onOpenSource, onLeft }: {
  id: string;
  backLabel: string;
  onBack: () => void;
  onTrashed: (trashed: boolean) => void;
  onOpenSource: (type: string, id: string) => void;
  onLeft: (message: string, toTrash: boolean) => void;
}) {
  const declarations = useSourceDeclarations();
  const [state, setState] = useState<ReaderState>({ kind: 'loading' });
  const [subscribed, setSubscribed] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [purging, setPurging] = useState(false);
  const [restoring, setRestoring] = useState<{ failed: string | null; running: boolean }>({ failed: null, running: false });
  const [recollect, setRecollect] = useState<Recollect>({ kind: 'idle' });
  const [statusChange, setStatusChange] = useState<StatusChange>({ kind: 'idle' });
  const untilUnmount = useUnmountSignal();
  const subscriptionChanges = useChanges(['documents'], (change) => change.kind === 'subscription');
  const documentChanges = useChanges(['documents'], (change) => change.kind === 'document' && change.id === id);

  useChangeRead(subscriptionChanges, [], (signal) => api.listSubscriptions(signal), (outcome) => {
    if ('value' in outcome) setSubscribed(new Set(outcome.value.subscriptions.map((source) => `${source.type}:${source.id}`)));
  });

  useChangeRead(documentChanges, [id], (signal) => readEither(id, signal), (outcome) => {
    if ('value' in outcome) { setState(outcome.value); onTrashed(outcome.value.kind === 'trashed'); return; }
    const { error } = outcome;
    if (error instanceof ApiError && error.code === 'document_not_found') setState({ kind: 'missing' });
    else setState({ kind: 'error', message: error instanceof Error ? error.message : '無法讀取這份文件。' });
  });

  function restore(document: TrashedDocument): void {
    setRestoring({ failed: null, running: true });
    api.restoreDocument(document.id).then(() => onLeft(`已還原「${document.title}」。`, true), (error: unknown) => {
      setRestoring({ failed: error instanceof Error ? error.message : '無法還原，請稍後再試。', running: false });
    });
  }

  function recollectDocument(): void {
    setRecollect({ kind: 'running' });
    const unmounted = untilUnmount();
    const finish = (next: Recollect) => { if (!unmounted.aborted) setRecollect(next); };
    const url = sourceUrlOfDocumentId(declarations, id);
    const type = id.slice(0, Math.max(0, id.indexOf(':')));
    const item = declarations.get(type)?.item;
    const awaitRecollectOutcome = (jobId: string) => readUntil(changeHub, () => api.getJob(jobId), (job) => job.state !== 'queued' && job.state !== 'running',
      (change) => change.kind === 'job' && change.id === jobId, unmounted).then((job) => {
      if (job.state === 'completed' && (job.result?.outcome === 'created' || job.result?.outcome === 'existing')) finish({ kind: 'idle' });
      else finish({ kind: 'failed', message: job.error?.message ?? `這${item?.measureWord ?? '份'}${item?.noun ?? '文件'}沒有收集回來，請到記錄頁查看原因。` });
    });
    if (!url) finish({ kind: 'failed', message: '無法辨識這份文件的網址。' });
    else api.collect(url).then((submission) => awaitRecollectOutcome(submission.job.id))
      .catch((error: unknown) => finish({ kind: 'failed', message: error instanceof Error ? error.message : '無法重新收集，請稍後再試。' }));
  }

  function changeStatus(document: SavedDocument): void {
    setStatusChange({ kind: 'running' });
    api.setDocumentStatus(document.id, document.status === 'draft' ? 'published' : 'draft').then((changed) => {
      setState({ kind: 'ready', document: changed });
      setStatusChange({ kind: 'idle' });
    }, (error: unknown) => {
      setStatusChange({ kind: 'failed', message: error instanceof Error ? error.message : '無法變更文件狀態。' });
    });
  }

  return <div className="reader" data-testid="reader">
    <div className="reader-bar">
      <button type="button" className="button" onClick={onBack} data-testid="reader-back">
        <Icon name="back" size={15} />{backLabel}</button>
      <span className="spacer" />
      {state.kind === 'ready' ? <button type="button" className={state.document.status === 'draft' ? 'button primary' : 'button'} disabled={statusChange.kind === 'running'}
        onClick={() => changeStatus(state.document)} data-testid="reader-status">{state.document.status === 'draft' ? '發布' : '改回草稿'}</button> : null}
      {state.kind === 'ready' ? <a className="button" href={state.document.sourceUrl} target="_blank" rel="noopener noreferrer" data-testid="reader-source-link">
        <Icon name="external" size={15} />{declarations.get(state.document.sourceType)?.item.openOriginalLabel ?? '開啟原始內容'}
      </a> : null}
      {state.kind === 'trashed' ? <>
        <button type="button" className="button primary" disabled={restoring.running} onClick={() => restore(state.document)} data-testid="reader-restore">還原</button>
        <button type="button" className="button danger-outline" onClick={() => setPurging(true)} data-testid="reader-purge">永久刪除</button>
      </> : <button type="button" className="button icon" aria-label="刪除文件" title="刪除文件" disabled={state.kind !== 'ready'}
        onClick={() => setDeleting(true)} data-testid="reader-delete"><Icon name="trash" size={15} /></button>}
    </div>
    <article className="reader-article">
      {state.kind === 'loading' ? <p className="loading" role="status">正在載入文件…</p> : null}
      {state.kind === 'missing' ? <section className="reader-missing" data-testid="reader-missing">
        <h1 className="reader-title">找不到這份文件</h1>
        <p>這份文件可能已被移除，或網址有誤。回到文件頁可以重新搜尋或瀏覽。</p>
      </section> : null}
      {state.kind === 'deleted' ? <section className="reader-missing" data-testid="reader-deleted">
        <h1 className="reader-title">這份文件已刪除</h1>
        {recollect.kind === 'failed' ? <p className="add-problem" role="alert">{recollect.message}</p> : null}
        {sourceUrlOfDocumentId(declarations, id) ? <button type="button" className="button primary" disabled={recollect.kind === 'running'} onClick={recollectDocument}
          data-testid="reader-recollect">{recollect.kind === 'running' ? '收集中…' : '重新收集'}</button> : null}
      </section> : null}
      {state.kind === 'error' ? <p className="documents-error" role="alert">{state.message}</p> : null}
      {state.kind === 'ready' && statusChange.kind === 'failed' ? <p className="add-problem" role="alert" data-testid="reader-status-problem">{statusChange.message}</p> : null}
      {state.kind === 'trashed' && restoring.failed ? <p className="add-problem" role="alert">{restoring.failed}</p> : null}
      {state.kind === 'ready' || state.kind === 'trashed' ? <ReaderDocument document={state.document}
        subscribed={subscribed.has(`${state.document.sourceType}:${state.document.publisher.id}`)} onOpenSource={onOpenSource} /> : null}
    </article>
    {deleting && state.kind === 'ready' ? <ConfirmDeleteDocument document={state.document} onCancel={() => setDeleting(false)}
      onDeleted={(message) => { setDeleting(false); onLeft(message, false); }} /> : null}
    {purging && state.kind === 'trashed' ? <ConfirmPurge purge={{ kind: 'document', document: state.document }} onCancel={() => setPurging(false)}
      onPurged={(message) => { setPurging(false); onLeft(message, true); }} /> : null}
  </div>;
}

async function readEither(id: string, signal: AbortSignal): Promise<ReaderState> {
  try {
    return { kind: 'ready', document: await api.readDocument(id, signal) };
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'document_deleted')) throw error;
  }
  try {
    return { kind: 'trashed', document: await api.readTrashed(id, signal) };
  } catch (error) {
    if (error instanceof ApiError && error.code === 'document_not_found') return { kind: 'deleted' };
    throw error;
  }
}

function ReaderDocument({ document, subscribed, onOpenSource }: {
  document: SavedDocument | TrashedDocument;
  subscribed: boolean;
  onOpenSource: (type: string, id: string) => void;
}) {
  const declarations = useSourceDeclarations();
  const subtitle = subtitleLabel(declarations, document);
  const publisherId = document.publisher.id;
  return <>
    <header className="reader-header">
      {subscribed && publisherId
        ? <a className="reader-publisher" href={sourcePath(document.sourceType, publisherId)} onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
          event.preventDefault();
          onOpenSource(document.sourceType, publisherId);
        }} data-testid="reader-publisher"><Icon name={document.sourceType} size={14} />{document.publisher.name}</a>
        : <span className="reader-publisher" data-testid="reader-publisher"><Icon name={document.sourceType} size={14} />{document.publisher.name}</span>}
      <h1 className="reader-title" tabIndex={-1}>{document.title}</h1>
      <p className="reader-meta">
        {document.status === 'draft' ? <span className="draft-chip" data-testid="reader-draft-chip">草稿</span> : null}
        <span className={document.publishedAt ? undefined : 'unknown'}>{publishedLabel(document.publishedAt)}</span>
        <span>{collectedLabel(document.collectedAt)}</span>
        {subtitle ? <span>{subtitle}</span> : null}
        {'deletedAt' in document ? <span className="reader-deleted-at" data-testid="reader-deleted-at">{deletedLabel(document.deletedAt)}</span> : null}
      </p>
    </header>
    <div className="reader-body" data-testid="reader-body"><MarkdownBody markdown={document.bodyMarkdown} /></div>
  </>;
}
