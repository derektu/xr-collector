import { useRef, useState, type MouseEvent } from 'react';
import { useChangeRead, useChanges } from '../infra/use-changes.js';
import type { TrashedDocumentMetadata } from '../../../shared/documents/document-types.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { ConfirmPurge } from './ConfirmPurge.js';
import { STATUS_BADGE_LABELS, deletedShortLabel, readerPath, sourceTag } from './document-presentation.js';
import { useDismiss } from '../infra/dismiss.js';
import { menuPlace, useFloatingPosition } from '../infra/floating-position.js';
import { openInApp } from '../shell/history-navigation.js';
import { Icon } from '../shell/icons.js';
import { useSourceDeclarations } from '../sources/source-declarations.js';

export function TrashPage({ onOpen, onNotice }: {
  onOpen: (id: string) => void;
  onNotice: (message: string, tone?: 'ok' | 'error') => void;
}) {
  const [documents, setDocuments] = useState<TrashedDocumentMetadata[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [edits, setEdits] = useState(0);
  const changes = useChanges(['documents']);
  useChangeRead(changes, [edits], (signal) => api.listTrash(signal), (outcome) => {
    if ('value' in outcome) { setDocuments(outcome.value); setFailure(null); return; }
    setFailure(errorText(outcome.error, '無法讀取垃圾桶。'));
  });

  function changed(message: string): void {
    onNotice(message);
    setEdits((value) => value + 1);
  }

  function open(event: MouseEvent<HTMLAnchorElement>, id: string): void {
    openInApp(event, () => onOpen(id));
  }

  return <>
    <div className="page-header">
      <h1 className="page-title" tabIndex={-1} data-page-heading>垃圾桶</h1>
      <div className="header-actions">{documents?.length ? <EmptyTrash count={documents.length} onEmptied={changed} /> : null}</div>
    </div>
    {failure && !documents ? <p className="documents-error" role="alert" data-testid="trash-error">{failure}</p> : null}
    {documents ? <TrashList documents={documents} onOpen={open} onChanged={changed} onNotice={onNotice} /> : null}
  </>;
}

function EmptyTrash({ count, onEmptied }: { count: number; onEmptied: (message: string) => void }) {
  const [confirming, setConfirming] = useState(false);
  return <>
    <button type="button" className="button danger-outline" onClick={() => setConfirming(true)} data-testid="empty-trash">清空垃圾桶</button>
    {confirming ? <ConfirmPurge purge={{ kind: 'all', count }} onCancel={() => setConfirming(false)}
      onPurged={(message) => { setConfirming(false); onEmptied(message); }} /> : null}
  </>;
}

function TrashList({ documents, onOpen, onChanged, onNotice }: {
  documents: TrashedDocumentMetadata[];
  onOpen: (event: MouseEvent<HTMLAnchorElement>, id: string) => void;
  onChanged: (message: string) => void;
  onNotice: (message: string, tone?: 'ok' | 'error') => void;
}) {
  const declarations = useSourceDeclarations();
  if (documents.length === 0) return <section className="documents-none" data-testid="trash-empty"><h3>垃圾桶是空的</h3></section>;
  return <ol className="document-list" data-testid="trash-list">
    {documents.map((document) => <li key={document.id} className="document-item trash-item" data-testid="trash-row" data-id={document.id}>
      <a className="document-row" href={readerPath(document.id)} onClick={(event) => onOpen(event, document.id)}>
        <span className="document-main">
          <span className="document-title">
            {STATUS_BADGE_LABELS[document.status]
              ? <span className="draft-chip" data-testid="trash-draft-chip">{STATUS_BADGE_LABELS[document.status]}</span>
              : null}{document.title}
          </span>
          <span className="document-excerpt">{sourceTag(declarations, document)} · {deletedShortLabel(document.deletedAt)}</span>
        </span>
      </a>
      <TrashActions document={document} onChanged={onChanged} onFailed={(message) => onNotice(message, 'error')} />
    </li>)}
  </ol>;
}

function TrashActions({ document: item, onChanged, onFailed }: {
  document: TrashedDocumentMetadata;
  onChanged: (message: string) => void;
  onFailed: (message: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [purging, setPurging] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const menuList = useRef<HTMLDivElement>(null);
  useFloatingPosition(menuOpen, moreButton, menuList, menuPlace());
  useDismiss(menuOpen, menu, () => setMenuOpen(false));

  function restore(): void {
    setRestoring(true);
    api.restoreDocument(item.id).then(() => onChanged(`已還原「${item.title}」。`), (error: unknown) => {
      setRestoring(false);
      onFailed(errorText(error, '無法還原，請稍後再試。'));
    });
  }

  return <div className="document-actions trash-actions">
    <button type="button" className="button" disabled={restoring} onClick={restore} data-testid="trash-restore">還原</button>
    <div className="menu-anchor" ref={menu}>
      <button ref={moreButton} type="button" className="icon-only" aria-label={`${item.title} 的更多動作`} aria-haspopup="menu" aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)} data-testid="trash-more"><Icon name="more" size={15} /></button>
      {menuOpen ? <div ref={menuList} className="menu" role="menu">
        <button type="button" role="menuitem" className="danger" onClick={() => { setMenuOpen(false); setPurging(true); }} data-testid="trash-purge">永久刪除</button>
      </div> : null}
    </div>
    {purging ? <ConfirmPurge purge={{ kind: 'document', document: item }} onCancel={() => setPurging(false)}
      onPurged={(message) => { setPurging(false); onChanged(message); }} /> : null}
  </div>;
}
