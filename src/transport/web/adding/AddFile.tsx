import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { DOCUMENT_STATUS_OPTIONS } from '../../../shared/sources/collection-settings.js';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { api } from '../api/api-client.js';
import { ApiError } from '../api/api-error.js';
import { showModalOnMount } from '../infra/dialog.js';
import { useUnmountSignal } from '../infra/lifecycle.js';
import { Icon } from '../shell/icons.js';
import { SegmentedChoice } from '../shell/SegmentedChoice.js';
import { useSourceDeclarations } from '../sources/source-declarations.js';
import { lastDocumentStatus, rememberDocumentStatus } from './add-content.js';
import {
  createFileEntries,
  fileFailureLabel,
  fileImportConfig,
  formatFileSizeLimit,
  formatImportSummary,
  runWithConcurrency,
  UPLOAD_CONCURRENCY,
  type FileEntry,
  type FileEntryBase,
} from './add-file.js';

type Phase = 'empty' | 'selected' | 'processing' | 'done';

const SUPPORTED_FORMATS_PREFIX = 'PDF、Word、Excel、PowerPoint、CSV、HTML、Markdown、TXT · 單檔上限 ';

export function AddFile({ onClose, onOpenDocument }: {
  onClose: () => void;
  onOpenDocument: (id: string) => void;
}) {
  const declarations = useSourceDeclarations();
  const config = fileImportConfig(declarations);
  const fileInput = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const activeRun = useRef<AbortController | null>(null);
  const untilUnmount = useUnmountSignal();

  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [phase, setPhase] = useState<Phase>('empty');
  const [dragging, setDragging] = useState(false);
  const [saveStatus, setSaveStatus] = useState<DocumentStatus>(() => lastDocumentStatus('collect'));

  function appendFiles(fileList: FileList | readonly File[]): void {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const added = createFileEntries(incoming, () => nextId.current++, config);
    setEntries((previous) => [...previous, ...added]);
    setPhase('selected');
  }

  function handleFileInput(event: ChangeEvent<HTMLInputElement>): void {
    if (event.target.files) appendFiles(event.target.files);
    event.target.value = '';
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    if (!dragging) setDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    if (phase === 'processing' || phase === 'done') return;
    if (event.dataTransfer.files) appendFiles(event.dataTransfer.files);
  }

  function removeEntry(id: number): void {
    setEntries((previous) => {
      const next = previous.filter((entry) => entry.id !== id);
      if (next.length === 0) setPhase('empty');
      return next;
    });
  }

  function closeDialog(): void {
    activeRun.current?.abort();
    activeRun.current = null;
    onClose();
  }

  function transitionEntry(id: number, next: (base: FileEntryBase) => FileEntry): void {
    setEntries((previous) => previous.map((entry) => (
      entry.id === id
        ? next({ id: entry.id, file: entry.file, name: entry.name, ext: entry.ext, sizeLabel: entry.sizeLabel })
        : entry
    )));
  }

  async function startImport(): Promise<void> {
    const valid = entries.filter((entry) => entry.status === 'ready');
    if (valid.length === 0 || phase === 'processing') return;

    rememberDocumentStatus('collect', saveStatus);
    const queued: FileEntry[] = valid.map(({ id, file, name, ext, sizeLabel }) => ({ id, file, name, ext, sizeLabel, status: 'queued' }));
    setEntries(queued);
    setPhase('processing');

    const controller = new AbortController();
    activeRun.current = controller;
    const unmounted = untilUnmount();
    const signal = AbortSignal.any([controller.signal, unmounted]);

    await runWithConcurrency(queued, UPLOAD_CONCURRENCY, async (entry) => {
      if (signal.aborted) return;
      transitionEntry(entry.id, (base) => ({ ...base, status: 'running' }));
      try {
        const result = await api.uploadFile(entry.file, saveStatus, signal);
        if (signal.aborted) return;
        transitionEntry(entry.id, (base) => ({
          ...base,
          status: result.outcome === 'created' ? 'created' : 'existing',
          documentId: result.document.id,
        }));
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof ApiError ? error.code : 'extraction_failed';
        const reason = error instanceof Error ? error.message : '檔案擷取失敗。';
        transitionEntry(entry.id, (base) => ({
          ...base,
          status: 'failed',
          errorLabel: fileFailureLabel(code, config.failureLabels),
          errorReason: reason,
        }));
      }
    }, signal);

    if (activeRun.current === controller) activeRun.current = null;
    if (!signal.aborted) setPhase('done');
  }

  const validCount = entries.filter((entry) => entry.status === 'ready').length;
  const openPicker = () => fileInput.current?.click();

  return <dialog ref={showModalOnMount} className="add-dialog" aria-labelledby="add-file-title" data-testid="add-file-dialog"
    data-phase={phase}
    onCancel={(event) => { event.preventDefault(); closeDialog(); }}
    onClick={(event) => { if (event.target === event.currentTarget) closeDialog(); }}>
    <div className="add-body">
      <div className="dialog-titlebar">
        <h2 id="add-file-title" data-testid="add-file-title">加入檔案</h2>
        <button type="button" className="icon-only close-button" aria-label="關閉" onClick={closeDialog}><Icon name="close" /></button>
      </div>

      <input ref={fileInput} type="file" multiple accept={config.accept} className="visually-hidden"
        onChange={handleFileInput} data-testid="add-file-input" />

      {phase === 'empty' ? <div className={dragging ? 'file-dropzone dragging' : 'file-dropzone'}
        onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop} data-testid="add-file-dropzone">
        <div className="file-dropzone-icon" aria-hidden="true"><Icon name="file" size={20} /></div>
        <p className="file-dropzone-title">拖放檔案到這裡</p>
        <button type="button" className="button" onClick={openPicker} data-testid="add-file-choose" data-initial-focus>選擇檔案</button>
        <p className="file-dropzone-formats">{`${SUPPORTED_FORMATS_PREFIX}${formatFileSizeLimit(config.maxFileBytes)}`}</p>
      </div> : null}

      {phase === 'selected' ? <div className={dragging ? 'file-dropzone-compact dragging' : 'file-dropzone-compact'}
        onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop} data-testid="add-file-dropzone">
        <span>拖放更多檔案到這裡</span>
        <button type="button" className="button small" onClick={openPicker} data-testid="add-file-choose">選擇檔案</button>
      </div> : null}

      {phase === 'done' ? <div className="file-summary-bar" role="status" data-testid="add-file-summary">
        <span>{formatImportSummary(entries)}</span>
      </div> : null}

      {entries.length > 0 ? <ul className="file-list" data-testid="add-file-list">
        {entries.map((entry) => <li key={entry.id} className={entry.status === 'invalid' ? 'file-row invalid' : 'file-row'}
          data-testid="add-file-row" data-status={entry.status} data-file-name={entry.name}>
          <span className="file-ext">{entry.ext}</span>
          <div className="file-info">
            <span className="file-name" title={entry.name}>{entry.name}</span>
            <span className="file-sub">
              <span>{entry.sizeLabel}</span>
              {entry.status === 'failed' ? <><span>·</span><span className="file-reason" title={entry.errorReason}>{entry.errorReason}</span></> : null}
            </span>
          </div>
          <div className="file-right">
            {entry.status === 'invalid' ? <span className="status-chip error">{entry.invalidLabel}</span> : null}
            {entry.status === 'ready' || entry.status === 'invalid'
              ? <button type="button" className="icon-only" aria-label={`移除 ${entry.name}`} onClick={() => removeEntry(entry.id)} data-testid="add-file-remove"><Icon name="close" size={14} /></button>
              : null}
            {entry.status === 'queued' ? <span className="status-chip">等待中</span> : null}
            {entry.status === 'running' ? <span className="status-chip collecting"><span className="spinner" aria-hidden="true" />擷取中</span> : null}
            {entry.status === 'created' ? <>
              <span className="status-chip tracking">已加入</span>
              <button type="button" className="inline-link" onClick={() => onOpenDocument(entry.documentId)} data-testid="add-file-open">開啟</button>
            </> : null}
            {entry.status === 'existing' ? <>
              <span className="status-chip">已存在</span>
              <button type="button" className="inline-link" onClick={() => onOpenDocument(entry.documentId)} data-testid="add-file-open">開啟</button>
            </> : null}
            {entry.status === 'failed' ? <span className="status-chip error" title={entry.errorReason}>{entry.errorLabel}</span> : null}
          </div>
        </li>)}
      </ul> : null}

      {phase !== 'done' ? <div className="policy-row file-status-row">
        <span id="add-file-status-label">存成</span>
        <SegmentedChoice options={DOCUMENT_STATUS_OPTIONS} value={saveStatus} onChange={setSaveStatus}
          labelledBy="add-file-status-label" disabled={phase === 'processing'} testId="add-file-status" />
      </div> : null}

      <div className="dialog-actions">
        {phase === 'done'
          ? <button type="button" className="button primary" onClick={closeDialog} data-testid="add-file-done">完成</button>
          : <>
            <button type="button" className="button" onClick={closeDialog} data-testid="add-file-cancel">取消</button>
            <button type="button" className="button primary" disabled={phase === 'processing' || validCount === 0}
              onClick={() => void startImport()} data-testid="add-file-confirm">
              {phase === 'processing' ? '處理中…' : validCount > 0 ? `加入 ${validCount} 個檔案` : '加入'}
            </button>
          </>}
      </div>
    </div>
  </dialog>;
}
