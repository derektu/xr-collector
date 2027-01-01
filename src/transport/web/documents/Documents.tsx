import { useCallback, useRef, useState, type MouseEvent } from 'react';
import { DOCUMENT_ADD_ITEMS, type AddMode, type DocumentAddChoice } from '../adding/add-menu.js';
import { AddMenu } from '../adding/AddMenu.js';
import { ConfirmDeleteDocument } from './ConfirmDeleteDocument.js';
import type { DocumentMetadata, DocumentSources, DocumentStatus, DocumentStatusCounts } from '../../../shared/documents/document-types.js';
import { trimSearchQueryWhitespace } from '../../../shared/api/search-query.js';
import { errorText } from '../../../shared/lib/errors.js';
import { api } from '../api/api-client.js';
import { ApiError } from '../api/api-error.js';
import { radioIndexForKey } from '../shell/app-shell.js';
import {
  DOCUMENTS_PAGE_SIZE,
  SEARCH_DEBOUNCE_MS,
  STATUS_BADGE_LABELS,
  STATUS_FILTERS,
  STATUS_TRANSITIONS,
  collectedShortLabel,
  createdShortLabel,
  isNote,
  draftForQuery,
  pageWithRows,
  pageItems,
  parseSourceParam,
  publishedLabel,
  readerPath,
  snippetParts,
  sourceFilter,
  sourceOptions,
  sourceParam,
  sourceTag,
  statusFilterCount,
  totalPages,
  type DocumentListState,
} from './document-presentation.js';
import { isAppHistoryState, openInApp, type AppHistoryState } from '../shell/history-navigation.js';
import { useDismiss } from '../infra/dismiss.js';
import { menuPlace, useFloatingPosition } from '../infra/floating-position.js';
import { useTimeout } from '../infra/timing.js';
import { useChangeRead, useChanges } from '../infra/use-changes.js';
import { Icon } from '../shell/icons.js';
import { useSourceDeclarations } from '../sources/source-declarations.js';

interface Row {
  document: DocumentMetadata;
  excerpt?: string;
  snippet?: string;
}

interface Results {
  mode: 'browse' | 'search';
  rows: Row[];
  total: number;
  statusCounts: DocumentStatusCounts;
}

interface ListHistoryState extends AppHistoryState {
  documentsScroll?: number;
}

function isListHistoryState(value: unknown): value is ListHistoryState {
  if (!isAppHistoryState(value)) return false;
  const scroll = 'documentsScroll' in value ? value.documentsScroll : undefined;
  return scroll === undefined || typeof scroll === 'number';
}

export function Documents({ state, offline, scroller, onState, onOpen, onNavigate, onAdd, onAddFile, onWriteNote, onNotice }: {
  state: DocumentListState;
  offline: boolean;
  scroller: () => HTMLElement | null;
  onState: (state: DocumentListState) => void;
  onOpen: (id: string) => void;
  onNavigate: (page: 'settings') => void;
  onAdd: (mode: AddMode) => void;
  onAddFile: () => void;
  onWriteNote: () => void;
  onNotice: (message: string, tone?: 'ok' | 'error') => void;
}) {
  const declarations = useSourceDeclarations();
  const [draft, setDraft] = useState(state.query);
  const [sources, setSources] = useState<DocumentSources | null>(null);
  const [results, setResults] = useState<Results | null>(null);
  const [searchProblem, setSearchProblem] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [edits, setEdits] = useState(0);
  const sourceChanges = useChanges(['documents']);
  const listChanges = useChanges(['documents', 'search']);
  const sourceKey = sourceParam(state.source);
  const restoreScroll = useRef<number | null>(isListHistoryState(window.history.state) ? window.history.state.documentsScroll ?? null : null);

  const [draftQuery, setDraftQuery] = useState(state.query);
  if (draftQuery !== state.query) {
    setDraftQuery(state.query);
    setDraft(draftForQuery(draft, state.query));
  }

  useChangeRead(sourceChanges, [edits], (signal) => api.documentSources(signal), (outcome) => {
    if ('value' in outcome) setSources(outcome.value);
    else setLoadError(errorText(outcome.error, '無法讀取篩選清單。'));
  });

  const typedQuery = trimSearchQueryWhitespace(draft);
  useTimeout(() => onState({ query: typedQuery, source: parseSourceParam(sourceKey), status: state.status, page: 1 }),
    typedQuery === state.query ? null : SEARCH_DEBOUNCE_MS, typedQuery);

  useChangeRead(listChanges, [state.query, sourceKey, state.status, state.page, edits], async (signal) => {
    const filter = { ...sourceFilter(parseSourceParam(sourceKey)), ...(state.status ? { status: state.status } : {}) };
    const offset = (state.page - 1) * DOCUMENTS_PAGE_SIZE;
    const browse = () => api.listDocuments({ ...filter, offset, limit: DOCUMENTS_PAGE_SIZE }, signal)
      .then((page): Results => ({
        mode: 'browse', rows: page.documents.map((document) => ({ document, excerpt: document.excerpt })), total: page.total, statusCounts: page.statusCounts,
      }));
    setLoading(true);
    if (!state.query) return { results: await browse(), problem: null };
    try {
      const found = await api.searchDocuments({ query: state.query, ...filter, offset, limit: DOCUMENTS_PAGE_SIZE }, signal);
      return {
        results: {
          mode: 'search', rows: found.hits.map((hit) => ({ document: hit, snippet: hit.snippet })), total: found.total, statusCounts: found.statusCounts,
        } satisfies Results,
        problem: null,
      };
    } catch (error) {
      if (error instanceof ApiError && error.code === 'search_unavailable') return { results: await browse(), problem: error.message };
      throw error;
    }
  }, (outcome) => {
    if (!('value' in outcome)) {
      setLoadError(errorText(outcome.error, '無法讀取文件。'));
      setLoading(false);
      return;
    }
    const { rows, total } = outcome.value.results;
    const page = pageWithRows(state.page, rows.length, total);
    if (page !== state.page) { onState({ ...state, page }); return; }
    if (rows.length === 0) restoreScroll.current = null;
    setResults(outcome.value.results);
    setSearchProblem(outcome.value.problem);
    setLoadError(null);
    setLoading(false);
  });

  const restoreScrollOnList = useCallback((list: HTMLOListElement | null) => {
    if (!list || restoreScroll.current === null) return;
    const element = scroller();
    if (element) element.scrollTop = restoreScroll.current;
    restoreScroll.current = null;
  }, [scroller]);

  function open(event: MouseEvent<HTMLAnchorElement>, id: string): void {
    openInApp(event, () => {
      const scrollTop = scroller()?.scrollTop ?? 0;
      const current: ListHistoryState = isListHistoryState(window.history.state) ? window.history.state : {};
      window.history.replaceState({ ...current, documentsScroll: scrollTop } satisfies ListHistoryState, '');
      onOpen(id);
    });
  }

  function choose(choice: DocumentAddChoice): void {
    if (choice === 'note') onWriteNote();
    else if (choice === 'file') onAddFile();
    else onAdd(choice);
  }

  function deleted(message: string): void {
    onNotice(message);
    setEdits((value) => value + 1);
  }

  const options = sourceOptions(sources);
  const pages = totalPages(results?.total ?? 0);
  const emptyVault = sources?.total === 0;

  const heading = <div className="page-header">
    <h1 className="page-title" tabIndex={-1} data-page-heading>文件</h1>
    <div className="header-actions"><AddMenu label="新增" items={DOCUMENT_ADD_ITEMS} onChoose={choose} offline={offline} testId="add-document" /></div>
  </div>;
  if (emptyVault) {
    return <>
      {heading}
      <section className="empty-state" data-testid="documents-empty-vault">
        <h2>知識庫裡還沒有文件</h2>
        <AddMenu label="新增" items={DOCUMENT_ADD_ITEMS} onChoose={choose} primary align="start" offline={offline} testId="add-document-empty" />
      </section>
    </>;
  }

  return <>
    {heading}
    <div className="documents-toolbar" role="search">
      <label className="search-field">
        <span className="visually-hidden">搜尋文件</span>
        <span className="search-icon" aria-hidden="true"><Icon name="search" size={15} /></span>
        <input
          type="search"
          value={draft}
          placeholder="搜尋文件內容…"
          maxLength={500}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') onState({ ...state, query: trimSearchQueryWhitespace(draft), page: 1 }); }}
          data-testid="documents-search"
        />
        {draft ? <button type="button" className="search-clear" aria-label="清除搜尋" onClick={() => { setDraft(''); onState({ ...state, query: '', page: 1 }); }}>×</button> : null}
      </label>
      <label className="source-select">
        <span className="visually-hidden">篩選文件</span>
        <Icon name="sources" size={15} />
        <select value={sourceKey} onChange={(event) => onState({ ...state, source: parseSourceParam(event.target.value), page: 1 })} data-testid="documents-source">
          <option value={options.all.value}>{options.all.label}</option>
          {options.groups.map((group) => <optgroup key={group.label} label={group.label}>
            {group.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </optgroup>)}
        </select>
      </label>
    </div>

    {searchProblem ? <div className="search-warning" role="alert" data-testid="search-unavailable">
      <p><strong>搜尋暫時無法使用</strong>：{searchProblem} 下方先列出知識庫的文件，閱讀不受影響。</p>
      <button type="button" onClick={() => onNavigate('settings')}>前往設定</button>
    </div> : null}

    <div className="status-row">
      {results ? <StatusFilter status={state.status} counts={results.statusCounts} onChange={(status) => onState({ ...state, status, page: 1 })} /> : null}
      <div className="documents-summary" aria-live="polite" data-testid="documents-summary"
        data-mode={results?.mode} data-total={results?.total} data-loading={loading ? 'true' : 'false'}>
        {loadError ? <span className="documents-error">{loadError}</span>
          : results ? results.mode === 'search' ? `找到 ${results.total} 份` : `共 ${results.total} 份文件`
            : '正在載入…'}
        {loading && results ? <span className="documents-loading">更新中…</span> : null}
      </div>
    </div>

    {results && results.rows.length === 0 ? <section className="documents-none" data-testid="documents-no-results">
      {results.mode === 'search'
        ? <h3>沒有符合「{state.query}」的文件</h3>
        : <h3>沒有符合篩選條件的文件</h3>}
    </section> : null}

    {results && results.rows.length > 0 ? <ol ref={restoreScrollOnList} className="document-list" data-testid="document-list">
      {results.rows.map(({ document, excerpt, snippet }) => <li key={document.id} className="document-item">
        <a className="document-row" href={readerPath(document.id)} onClick={(event) => open(event, document.id)}>
          <span className="document-main">
            <span className="document-title">
              {STATUS_BADGE_LABELS[document.status]
                ? <span className="draft-chip" data-testid="document-draft-chip">{STATUS_BADGE_LABELS[document.status]}</span>
                : null}{document.title}
            </span>
            <span className="document-excerpt">{snippet !== undefined
              ? snippetParts(snippet).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>)
              : excerpt}</span>
          </span>
          <span className="document-meta">
            <span className="source-tag">{sourceTag(declarations, document)}</span>
            {isNote(document) ? <span className="document-collected">{createdShortLabel(document.collectedAt)}</span> : <>
              {publishedLabel(document.publishedAt) ? <span className="document-date">{publishedLabel(document.publishedAt)}</span> : null}
              <span className="document-collected">{collectedShortLabel(document.collectedAt)}</span>
            </>}
          </span>
        </a>
        <DocumentActions document={document} onDeleted={deleted}
          onStatusChanged={() => setEdits((value) => value + 1)} onFailed={(message) => onNotice(message, 'error')} />
      </li>)}
    </ol> : null}

    {results && results.total > DOCUMENTS_PAGE_SIZE ? <nav className="pagination" aria-label="分頁" data-testid="documents-pagination">
      <button type="button" disabled={state.page <= 1} onClick={() => onState({ ...state, page: state.page - 1 })}>上一頁</button>
      {pageItems(state.page, pages).map((page, index) => page === 'gap'
        ? <span key={`gap-${index}`} className="page-gap">…</span>
        : <button key={page} type="button" className={page === state.page ? 'page-number current' : 'page-number'} aria-current={page === state.page ? 'page' : undefined} onClick={() => onState({ ...state, page })}>{page}</button>)}
      <button type="button" disabled={state.page >= pages} onClick={() => onState({ ...state, page: state.page + 1 })}>下一頁</button>
    </nav> : null}
  </>;
}

function StatusFilter({ status, counts, onChange }: {
  status: DocumentStatus | null;
  counts: DocumentStatusCounts;
  onChange: (status: DocumentStatus | null) => void;
}) {
  const options = useRef<Array<HTMLButtonElement | null>>([]);
  const current = STATUS_FILTERS.findIndex((filter) => filter.status === status);
  return <div className="segmented" role="radiogroup" aria-label="文件狀態" data-testid="documents-status" onKeyDown={(event) => {
    const next = radioIndexForKey(event.key, current, STATUS_FILTERS.length);
    const nextFilter = next === null ? undefined : STATUS_FILTERS[next];
    if (!nextFilter || next === null) return;
    event.preventDefault();
    onChange(nextFilter.status);
    options.current[next]?.focus();
  }}>
    {STATUS_FILTERS.map((filter, index) => <button key={filter.label} ref={(element) => { options.current[index] = element; }} type="button" role="radio"
      aria-checked={filter.status === status} tabIndex={filter.status === status ? 0 : -1} className={filter.status === status ? 'active' : undefined}
      onClick={() => onChange(filter.status)} data-testid={`documents-status-${filter.status ?? 'all'}`}>
      {filter.label}<span className="count">{statusFilterCount(counts, filter.status)}</span>
    </button>)}
  </div>;
}

function DocumentActions({ document: item, onDeleted, onStatusChanged, onFailed }: {
  document: DocumentMetadata;
  onDeleted: (message: string) => void;
  onStatusChanged: () => void;
  onFailed: (message: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const menuList = useRef<HTMLDivElement>(null);
  useFloatingPosition(menuOpen, moreButton, menuList, menuPlace());
  useDismiss(menuOpen, menu, () => setMenuOpen(false));

  const transition = STATUS_TRANSITIONS[item.status];

  function changeStatus(): void {
    api.readDocument(item.id)
      .then((current) => api.setDocumentStatus(item.id, transition.next, current.revision))
      .then(onStatusChanged, (error: unknown) => onFailed(errorText(error, '無法變更文件狀態。')));
  }

  return <div className="document-actions">
    <div className="menu-anchor" ref={menu}>
      <button ref={moreButton} type="button" className="icon-only" aria-label={`${item.title} 的更多動作`} aria-haspopup="menu" aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)} data-testid="document-more"><Icon name="more" size={15} /></button>
      {menuOpen ? <div ref={menuList} className="menu" role="menu">
        <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); changeStatus(); }} data-testid="document-status-action">
          {transition.label}
        </button>
        <button type="button" role="menuitem" className="danger" onClick={() => { setMenuOpen(false); setDeleting(true); }}>刪除</button>
      </div> : null}
    </div>
    {deleting ? <ConfirmDeleteDocument document={item} onCancel={() => setDeleting(false)}
      onDeleted={(message) => { setDeleting(false); onDeleted(message); }} /> : null}
  </div>;
}
