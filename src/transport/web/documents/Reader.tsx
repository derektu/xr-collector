import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import type { DocumentContentEdit, SavedDocument, TrashedDocument } from '../../../shared/documents/document-types.js';
import { isActiveJobState } from '../../../shared/jobs/job-values.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { ApiError } from '../api/api-error.js';
import { ConfirmDeleteDocument } from './ConfirmDeleteDocument.js';
import { ConfirmPurge } from './ConfirmPurge.js';
import {
  NEW_NOTE_PATH, STATUS_BADGE_LABELS, STATUS_TRANSITIONS, collectedLabel, createdLabel, deletedLabel, isNote, publishedLabel, sourceLabel, sourceUrlOfDocumentId, subtitleLabel,
} from './document-presentation.js';
import { leaveButtons, readerSaveButtons, type EditSituation, type SaveButton } from './save-actions.js';
import { openInApp } from '../shell/history-navigation.js';
import { Icon, SourceIcon } from '../shell/icons.js';
import { MarkdownBody } from './MarkdownBody.js';
import { ReaderLinks } from './ReaderLinks.js';
import { DocumentEditor } from './DocumentEditor.js';
import { ConfirmLeave } from './ConfirmLeave.js';
import type { MarkdownEditor } from './markdown-editor.js';
import type { LeaveGuard } from '../shell/leave-guard.js';
import { sourcePath } from '../sources/source-presentation.js';
import { readUntil } from '../api/read-until.js';
import { useUnmountSignal } from '../infra/lifecycle.js';
import { changeHub, useChangeRead, useChanges } from '../infra/use-changes.js';
import { useSourceDeclarations } from '../sources/source-declarations.js';
import { NOTE_SOURCE_TYPE } from '../../../shared/documents/note.js';

type ReaderState =
  | { kind: 'new' }
  | { kind: 'loading' }
  | { kind: 'ready'; document: SavedDocument }
  | { kind: 'trashed'; document: TrashedDocument }
  | { kind: 'missing' }
  | { kind: 'deleted' }
  | { kind: 'error'; message: string };

type Recollect = { kind: 'idle' } | { kind: 'running' } | { kind: 'failed'; message: string };

type StatusChange = { kind: 'idle' } | { kind: 'running' } | { kind: 'failed'; message: string };

type Saving = { kind: 'idle' } | { kind: 'running'; button: SaveButton } | { kind: 'failed'; message: string };

export function Reader({ id, initial, backLabel, guard, leaving, onBack, onTrashed, onOpenSource, onLeft, onCreated }: {
  id: string | null;
  initial: SavedDocument | null;
  backLabel: string;
  guard: LeaveGuard;
  leaving: boolean;
  onBack: () => void;
  onTrashed: (trashed: boolean) => void;
  onOpenSource: (type: string, id: string) => void;
  onLeft: (message: string, toTrash: boolean) => void;
  onCreated: (document: SavedDocument) => void;
}) {
  const declarations = useSourceDeclarations();
  const owner = id ?? NEW_NOTE_PATH;
  const [state, setState] = useState<ReaderState>(id === null ? { kind: 'new' } : initial ? { kind: 'ready', document: initial } : { kind: 'loading' });
  const [subscribed, setSubscribed] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [purging, setPurging] = useState(false);
  const [restoring, setRestoring] = useState<{ kind: 'idle' } | { kind: 'running' } | { kind: 'failed'; message: string }>({ kind: 'idle' });
  const [recollect, setRecollect] = useState<Recollect>({ kind: 'idle' });
  const [statusChange, setStatusChange] = useState<StatusChange>({ kind: 'idle' });
  const [base, setBase] = useState<SavedDocument | null>(initial);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState<Saving>({ kind: 'idle' });
  const editor = useRef<MarkdownEditor | null>(null);
  const titleInput = useRef<HTMLTextAreaElement | null>(null);
  const [onBodyEdited] = useState(() => (edited: boolean) => guard.mark(owner, 'body', edited));
  const edits = useSyncExternalStore(guard.subscribe, () => guard.edits(owner));
  const untilUnmount = useUnmountSignal();
  const dirty = edits.size > 0;
  const subscriptionChanges = useChanges(['documents'], (change) => change.kind === 'subscription');
  const documentChanges = useChanges(['documents'], (change) => change.kind === 'document' && change.id === id);

  useChangeRead(subscriptionChanges, [], (signal) => api.listSubscriptions(signal), (outcome) => {
    if ('value' in outcome) setSubscribed(new Set(outcome.value.subscriptions.map((source) => `${source.type}:${source.id}`)));
  });

  useChangeRead(documentChanges, [id], (signal) => readEither(owner, signal), (outcome) => {
    if ('value' in outcome) {
      setState(outcome.value);
      onTrashed(outcome.value.kind === 'trashed');
      if (outcome.value.kind !== 'ready') guard.forget(owner);
      if (outcome.value.kind === 'ready' && !dirty && outcome.value.document.revision !== base?.revision) startFrom(outcome.value.document);
      return;
    }
    const { error } = outcome;
    if (dirty) return;
    if (error instanceof ApiError && error.code === 'document_not_found') setState({ kind: 'missing' });
    else setState({ kind: 'error', message: errorText(error, '無法讀取這份文件。') });
  }, id !== null);

  const situation: EditSituation | null = state.kind === 'new' ? { kind: 'new-note' }
    : state.kind === 'ready' ? { kind: 'document', status: state.document.status, dirty } : null;

  function isSubscribed(document: SavedDocument | TrashedDocument): boolean {
    return document.publisher?.id ? subscribed.has(`${document.sourceType}:${document.publisher.id}`) : false;
  }

  function restore(document: TrashedDocument): void {
    setRestoring({ kind: 'running' });
    api.restoreDocument(document.id).then(() => onLeft(`已還原「${document.title}」。`, true), (error: unknown) => {
      setRestoring({ kind: 'failed', message: errorText(error, '無法還原，請稍後再試。') });
    });
  }

  function recollectDocument(): void {
    setRecollect({ kind: 'running' });
    const unmounted = untilUnmount();
    const finish = (next: Recollect) => { if (!unmounted.aborted) setRecollect(next); };
    const url = sourceUrlOfDocumentId(declarations, owner);
    const type = owner.slice(0, Math.max(0, owner.indexOf(':')));
    const item = declarations.get(type)?.item;
    const awaitRecollectOutcome = (jobId: string) => readUntil(changeHub, () => api.getJob(jobId), (job) => !isActiveJobState(job.state),
      (change) => change.kind === 'job' && change.id === jobId, unmounted).then((job) => {
      if (job.state === 'completed' && (job.result?.outcome === 'created' || job.result?.outcome === 'existing')) finish({ kind: 'idle' });
      else finish({ kind: 'failed', message: job.error?.message ?? `這${item?.measureWord ?? '份'}${item?.noun ?? '文件'}沒有收集回來，請到記錄頁查看原因。` });
    });
    if (!url) finish({ kind: 'failed', message: '無法辨識這份文件的網址。' });
    else api.collect(url).then((submission) => awaitRecollectOutcome(submission.job.id))
      .catch((error: unknown) => finish({ kind: 'failed', message: errorText(error, '無法重新收集，請稍後再試。') }));
  }

  function startFrom(document: SavedDocument): void {
    setBase(document);
    setTitleDraft(null);
    guard.mark(owner, 'title', false);
    editor.current?.reset(document.bodyMarkdown);
    setSaving({ kind: 'idle' });
    setStatusChange({ kind: 'idle' });
  }

  function editTitle(value: string): void {
    const title = value.replace(/[\r\n]+/gu, ' ');
    setTitleDraft(title);
    guard.mark(owner, 'title', title !== (base?.title ?? ''));
  }

  async function refreshOnConflict(docId: string, resetIfClean: boolean, signal: AbortSignal): Promise<void> {
    let latest: ReaderState;
    try {
      latest = await readEither(docId, signal);
    } catch {
      return;
    }
    if (signal.aborted) return;
    if (latest.kind === 'ready') {
      setState(latest);
      onTrashed(false);
      if (resetIfClean && guard.edits(owner).size === 0) {
        setBase(latest.document);
        setTitleDraft(null);
        editor.current?.reset(latest.document.bodyMarkdown);
      }
      return;
    }
    if (resetIfClean && guard.edits(owner).size === 0) {
      setState(latest);
      onTrashed(latest.kind === 'trashed');
      guard.forget(owner);
    }
  }

  async function failed(error: unknown): Promise<void> {
    if (leaving) guard.stay();
    const unmounted = untilUnmount();
    if (id !== null && error instanceof ApiError && error.code === 'document_changed') {
      await refreshOnConflict(id, false, unmounted);
      if (unmounted.aborted) return;
    }
    setSaving({ kind: 'failed', message: errorText(error, '無法儲存，請稍後再試。') });
  }

  function save(button: SaveButton, then?: () => void): void {
    if (saving.kind === 'running') return;
    if (state.kind === 'new') {
      createNote(button, then);
      return;
    }
    if (!base) return;
    const title = (titleDraft ?? base.title).trim();
    if (title === '') return;
    const draft = edits.has('body') ? editor.current?.draft() : undefined;
    const edit: DocumentContentEdit = {
      revision: base.revision,
      ...(title !== base.title ? { title } : {}),
      ...(draft ? { bodyMarkdown: draft.markdown } : {}),
      ...(button.status !== base.status ? { status: button.status } : {}),
    };
    if (edit.title === undefined && edit.bodyMarkdown === undefined && edit.status === undefined) {
      editTitle(base.title);
      then?.();
      return;
    }
    setSaving({ kind: 'running', button });
    api.updateDocument(base.id, edit).then((saved) => {
      setState({ kind: 'ready', document: saved });
      setBase(saved);
      const typed = titleInput.current?.value ?? saved.title;
      const titleStillEdited = typed.trim() !== saved.title;
      setTitleDraft(titleStillEdited ? typed : null);
      guard.mark(owner, 'title', titleStillEdited);
      draft?.markSaved();
      setSaving({ kind: 'idle' });
      then?.();
    }, failed);
  }

  function createNote(button: SaveButton, then?: () => void): void {
    const title = (titleDraft ?? '').trim();
    if (title === '') return;
    const draft = editor.current?.draft();
    setSaving({ kind: 'running', button });
    api.createNote({ title, bodyMarkdown: draft?.markdown ?? '', status: button.status }).then((created) => {
      guard.forget(owner);
      if (then) then();
      else onCreated(created);
    }, failed);
  }

  function discard(): void {
    if (state.kind === 'ready') startFrom(state.document);
  }

  function saveOnShortcut(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (situation && (dirty || situation.kind === 'new-note')) save(leaveButtons(situation).save);
  }

  function changeStatus(document: SavedDocument): void {
    setStatusChange({ kind: 'running' });
    const unmounted = untilUnmount();
    api.setDocumentStatus(document.id, STATUS_TRANSITIONS[document.status].next, document.revision).then((changed) => {
      if (unmounted.aborted) return;
      setState({ kind: 'ready', document: changed });
      setBase(changed);
      setStatusChange({ kind: 'idle' });
    }, async (error: unknown) => {
      if (error instanceof ApiError && error.code === 'document_changed') {
        await refreshOnConflict(document.id, true, unmounted);
        if (unmounted.aborted) return;
      }
      setStatusChange({ kind: 'failed', message: errorText(error, '無法變更文件狀態。') });
    });
  }

  const editable = state.kind === 'new' || (state.kind === 'ready' && base !== null);
  const blankTitle = (titleDraft ?? base?.title ?? '').trim() === '';
  const saveBar = situation ? readerSaveButtons(situation) : null;
  const leaveChoices = situation ? leaveButtons(situation) : null;
  const statusTransition = state.kind === 'ready' ? STATUS_TRANSITIONS[state.document.status] : null;
  const running = saving.kind === 'running' ? saving.button : null;
  const titleInputField = <textarea ref={titleInput} className="reader-title-input" aria-label="標題" placeholder="標題" rows={1} spellCheck={false}
    value={titleDraft ?? base?.title ?? ''} onChange={(event) => editTitle(event.target.value)}
    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); editor.current?.focus(); } }} data-testid="reader-title-input" />;
  return <div className="reader" data-testid="reader" data-dirty={dirty} data-new-note={state.kind === 'new' || undefined}
    onKeyDown={editable ? saveOnShortcut : undefined}>
    <div className="reader-bar">
      <button type="button" className="button" onClick={onBack} data-testid="reader-back">
        <Icon name="back" size={15} />{backLabel}</button>
      <span className="spacer" />
      {saveBar ? <>
        {saveBar.discard ? <button type="button" className="button" disabled={running !== null} onClick={discard} data-testid="reader-discard">{saveBar.discard}</button> : null}
        {saveBar.saves.map((button) => <button key={button.id} type="button" className={button.primary ? 'button primary' : 'button'}
          disabled={running !== null || blankTitle} onClick={() => save(button)} data-testid={`reader-${button.id}`} data-status={button.status}>
          {running === button ? button.runningLabel : button.label}</button>)}
      </> : null}
      {state.kind === 'ready' && !saveBar && statusTransition ? <button type="button" className={statusTransition.primary ? 'button primary' : 'button'} disabled={statusChange.kind === 'running'}
        onClick={() => changeStatus(state.document)} data-testid="reader-status">{statusTransition.label}</button> : null}
      {state.kind === 'ready' && !saveBar && state.document.sourceUrl !== null ? <a className="button" href={state.document.sourceUrl} target="_blank" rel="noopener noreferrer"
        data-testid="reader-source-link">
        <Icon name="external" size={15} />{declarations.get(state.document.sourceType)?.item.openOriginalLabel ?? '開啟原始內容'}
      </a> : null}
      {state.kind === 'trashed' ? <>
        <button type="button" className="button primary" disabled={restoring.kind === 'running'} onClick={() => restore(state.document)} data-testid="reader-restore">還原</button>
        <button type="button" className="button danger-outline" onClick={() => setPurging(true)} data-testid="reader-purge">永久刪除</button>
      </> : saveBar ? null : <button type="button" className="button icon" aria-label="刪除文件" title="刪除文件" disabled={state.kind !== 'ready'}
        onClick={() => setDeleting(true)} data-testid="reader-delete"><Icon name="trash" size={15} /></button>}
    </div>
    <article className={editable ? 'reader-article editing' : 'reader-article'}>
      {state.kind === 'loading' ? <p className="loading" role="status">正在載入文件…</p> : null}
      {state.kind === 'missing' ? <section className="reader-missing" data-testid="reader-missing">
        <h1 className="reader-title">找不到這份文件</h1>
        <p>這份文件可能已被移除，或網址有誤。回到文件頁可以重新搜尋或瀏覽。</p>
      </section> : null}
      {state.kind === 'deleted' ? <section className="reader-missing" data-testid="reader-deleted">
        <h1 className="reader-title">這份文件已刪除</h1>
        {recollect.kind === 'failed' ? <p className="add-problem" role="alert">{recollect.message}</p> : null}
        {sourceUrlOfDocumentId(declarations, owner) ? <button type="button" className="button primary" disabled={recollect.kind === 'running'} onClick={recollectDocument}
          data-testid="reader-recollect">{recollect.kind === 'running' ? '收集中…' : '重新收集'}</button> : null}
      </section> : null}
      {state.kind === 'error' ? <p className="documents-error" role="alert">{state.message}</p> : null}
      {state.kind === 'ready' && statusChange.kind === 'failed' ? <p className="add-problem" role="alert" data-testid="reader-status-problem">{statusChange.message}</p> : null}
      {(state.kind === 'ready' || state.kind === 'new') && saving.kind === 'failed'
        ? <p className="add-problem" role="alert" data-testid="reader-save-problem">{saving.message}</p> : null}
      {state.kind === 'trashed' && restoring.kind === 'failed' ? <p className="add-problem" role="alert">{restoring.message}</p> : null}
      {state.kind === 'trashed' ? <ReaderDocument document={state.document} subscribed={isSubscribed(state.document)} onOpenSource={onOpenSource}
        body={<ReaderLinks><div className="reader-body" data-testid="reader-body"><MarkdownBody markdown={state.document.bodyMarkdown} /></div></ReaderLinks>} /> : null}
      {state.kind === 'ready' && base ? <ReaderDocument document={state.document} subscribed={isSubscribed(state.document)} onOpenSource={onOpenSource}
        title={titleInputField} body={<DocumentEditor markdown={base.bodyMarkdown} editor={editor} onEdited={onBodyEdited} />} /> : null}
      {state.kind === 'new' ? <ReaderDocument document={null} subscribed={false} onOpenSource={onOpenSource}
        title={titleInputField} body={<DocumentEditor markdown="" editor={editor} onEdited={onBodyEdited} />} /> : null}
    </article>
    {leaving && leaveChoices ? <ConfirmLeave choices={leaveChoices} saving={running !== null} canSave={!blankTitle} onCancel={() => guard.stay()}
      onDiscard={() => { discard(); guard.proceed(); }} onSave={() => save(leaveChoices.save, () => guard.proceed())} /> : null}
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

function ReaderDocument({ document, subscribed, onOpenSource, title, body }: {
  document: SavedDocument | TrashedDocument | null;
  subscribed: boolean;
  onOpenSource: (type: string, id: string) => void;
  title?: ReactNode;
  body: ReactNode;
}) {
  const declarations = useSourceDeclarations();
  const sourceType = document?.sourceType ?? NOTE_SOURCE_TYPE;
  const publisher = document?.publisher ?? null;
  const publisherId = publisher?.id ?? null;
  const publisherName = publisher?.name ?? sourceLabel(declarations, sourceType);
  return <>
    <header className="reader-header">
      {subscribed && publisherId
        ? <a className="reader-publisher" href={sourcePath(sourceType, publisherId)} onClick={(event) => openInApp(event, () => onOpenSource(sourceType, publisherId))}
          data-testid="reader-publisher"><SourceIcon name={sourceType} size={14} />{publisherName}</a>
        : <span className="reader-publisher" data-testid="reader-publisher"><SourceIcon name={sourceType} size={14} />{publisherName}</span>}
      <h1 className="reader-title" tabIndex={-1}>{title ?? document?.title}</h1>
      {document ? <ReaderMeta document={document} /> : null}
    </header>
    {body}
  </>;
}

function ReaderMeta({ document }: { document: SavedDocument | TrashedDocument }) {
  const declarations = useSourceDeclarations();
  const subtitle = subtitleLabel(declarations, document);
  const published = publishedLabel(document.publishedAt);
  return <p className="reader-meta">
    {STATUS_BADGE_LABELS[document.status]
      ? <span className="draft-chip" data-testid="reader-draft-chip">{STATUS_BADGE_LABELS[document.status]}</span>
      : null}
    {isNote(document) ? <span>{createdLabel(document.collectedAt)}</span> : <>
      {published ? <span>{published}</span> : null}
      <span>{collectedLabel(document.collectedAt)}</span>
    </>}
    {subtitle ? <span>{subtitle}</span> : null}
    {'deletedAt' in document ? <span className="reader-deleted-at" data-testid="reader-deleted-at">{deletedLabel(document.deletedAt)}</span> : null}
  </p>;
}
