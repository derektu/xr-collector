import { markdownToPlainText } from '../../../shared/documents/document-text.js';
import { trimSearchQueryWhitespace } from '../../../shared/api/search-query.js';
import { localDate, localDateTime, localMonthDay, pad2 } from '../../../shared/lib/date-format.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import type { DocumentFilter, DocumentMetadata, DocumentSources, DocumentSourceType, DocumentStatus, DocumentStatusCounts } from '../../../shared/documents/document-types.js';
import {
  DOCUMENT_STATUSES, DOCUMENT_STATUS_LABELS, parseDocumentStatus, totalDocumentStatusCounts,
} from '../../../shared/documents/document-status.js';
import { NOTE_SOURCE_TYPE } from '../../../shared/documents/note.js';

export const DOCUMENTS_PAGE_SIZE = 20;
export const SEARCH_DEBOUNCE_MS = 300;

export interface DocumentSourceChoice {
  sourceType: DocumentSourceType;
  publisherId: string | null;
}

export interface DocumentListState {
  query: string;
  source: DocumentSourceChoice | null;
  status: DocumentStatus | null;
  page: number;
}

export function parseListState(search: string): DocumentListState {
  const parameters = new URLSearchParams(search);
  const page = Number.parseInt(parameters.get('page') ?? '1', 10);
  return {
    query: parameters.get('q') ?? '',
    source: parseSourceParam(parameters.get('source') ?? ''),
    status: parseDocumentStatus(parameters.get('status')),
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

export function listStateSearch(state: DocumentListState): string {
  const parameters = new URLSearchParams();
  if (state.query) parameters.set('q', state.query);
  if (state.source) parameters.set('source', sourceParam(state.source));
  if (state.status) parameters.set('status', state.status);
  if (state.page > 1) parameters.set('page', String(state.page));
  const text = parameters.toString();
  return text ? `?${text}` : '';
}

export function draftForQuery(draft: string, query: string): string {
  return trimSearchQueryWhitespace(draft) === query ? draft : query;
}

export function sourceParam(source: DocumentSourceChoice | null): string {
  if (!source) return '';
  return source.publisherId === null ? source.sourceType : `${source.sourceType}:${source.publisherId}`;
}

export function parseSourceParam(text: string): DocumentSourceChoice | null {
  if (!text) return null;
  const separator = text.indexOf(':');
  if (separator < 0) return { sourceType: text, publisherId: null };
  return { sourceType: text.slice(0, separator), publisherId: text.slice(separator + 1) };
}

export function sameSource(left: DocumentSourceChoice | null, right: DocumentSourceChoice | null): boolean {
  return sourceParam(left) === sourceParam(right);
}

export function sourceFilter(source: DocumentSourceChoice | null): DocumentFilter {
  if (!source) return {};
  return source.publisherId === null ? { sourceType: source.sourceType } : { sourceType: source.sourceType, publisherId: source.publisherId };
}

export const STATUS_FILTERS: ReadonlyArray<{ status: DocumentStatus | null; label: string }> = [
  { status: null, label: '全部' },
  ...DOCUMENT_STATUSES.map((status) => ({ status, label: DOCUMENT_STATUS_LABELS[status] })),
];

export const STATUS_BADGE_LABELS: Readonly<Record<DocumentStatus, string | null>> = {
  published: null,
  draft: DOCUMENT_STATUS_LABELS.draft,
};

interface DocumentStatusTransition {
  next: DocumentStatus;
  label: string;
  primary: boolean;
}

export const STATUS_TRANSITIONS: Readonly<Record<DocumentStatus, DocumentStatusTransition>> = {
  draft: { next: 'published', label: '發布', primary: true },
  published: { next: 'draft', label: '改回草稿', primary: false },
};

export function statusFilterCount(counts: DocumentStatusCounts, status: DocumentStatus | null): number {
  return status ? counts[status] : totalDocumentStatusCounts(counts);
}

export interface SourceOption {
  value: string;
  label: string;
}

export interface SourceOptionGroup {
  label: string;
  options: SourceOption[];
}

export type SourceMenuEntry =
  | { source: null; scope: 'all'; count: number }
  | { source: DocumentSourceChoice; scope: 'type'; typeLabel: string; count: number; publishers: boolean }
  | { source: DocumentSourceChoice; scope: 'publisher'; name: string; removed: boolean; count: number };

export function sourceMenu(sources: DocumentSources | null): { all: SourceMenuEntry; groups: Array<{ label: string; entries: SourceMenuEntry[] }> } {
  return {
    all: { source: null, scope: 'all', count: sources?.total ?? 0 },
    groups: (sources?.groups ?? []).map((group) => ({
      label: group.label,
      entries: [
        { source: { sourceType: group.sourceType, publisherId: null }, scope: 'type', typeLabel: group.label, count: group.count, publishers: group.publishers.length > 0 },
        ...group.publishers.map((publisher): SourceMenuEntry => ({
          source: { sourceType: group.sourceType, publisherId: publisher.id ?? 'none' }, scope: 'publisher', name: publisher.name, removed: publisher.removed, count: publisher.count,
        })),
      ],
    })),
  };
}

function sourceMenuText(entry: SourceMenuEntry): string {
  switch (entry.scope) {
    case 'all': return `全部（${entry.count}）`;
    case 'type': return `${entry.typeLabel}${entry.publishers ? '・全部' : ''}（${entry.count}）`;
    case 'publisher': return `${entry.name}${entry.removed ? '・已移除' : ''}（${entry.count}）`;
  }
}

export function sourceOptions(sources: DocumentSources | null): { all: SourceOption; groups: SourceOptionGroup[] } {
  const menu = sourceMenu(sources);
  const option = (entry: SourceMenuEntry) => ({ value: sourceParam(entry.source), label: sourceMenuText(entry) });
  return { all: option(menu.all), groups: menu.groups.map((group) => ({ label: group.label, options: group.entries.map(option) })) };
}

export function sourceLabel(declarations: SourceDeclarations, sourceType: DocumentSourceType): string {
  return declarations.get(sourceType)?.label ?? sourceType;
}

export function sourceTag(declarations: SourceDeclarations, document: DocumentMetadata): string {
  const label = sourceLabel(declarations, document.sourceType);
  return document.publisher ? `${label} · ${document.publisher.name}` : label;
}

export function isNote(document: Pick<DocumentMetadata, 'sourceType'>): boolean {
  return document.sourceType === NOTE_SOURCE_TYPE;
}

export function publishedDate(publishedAt: string | null): string | null {
  if (!publishedAt) return null;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(publishedAt)) return publishedAt;
  const date = new Date(publishedAt);
  return Number.isNaN(date.getTime()) ? null : localDate(date);
}

export function publishedLabel(publishedAt: string | null): string | null {
  const date = publishedDate(publishedAt);
  return date ? `發布 ${date}` : null;
}

export function collectedShortLabel(collectedAt: string): string {
  return `收集 ${localMonthDay(new Date(collectedAt))}`;
}

export function createdShortLabel(collectedAt: string): string {
  return `建立 ${localMonthDay(new Date(collectedAt))}`;
}

export function deletedShortLabel(deletedAt: string): string {
  return `刪除日期 ${localMonthDay(new Date(deletedAt))}`;
}

export function deletedLabel(deletedAt: string): string {
  return `刪除日期 ${localDate(new Date(deletedAt))}`;
}

export function collectedLabel(collectedAt: string): string {
  return `收集 ${localDateTime(new Date(collectedAt))}`;
}

export function createdLabel(collectedAt: string): string {
  return `建立 ${localDateTime(new Date(collectedAt))}`;
}

export function dateTimeLabel(value: string): string {
  const date = new Date(value);
  return `${localDateTime(date)}:${pad2(date.getSeconds())}`;
}

export function subtitleLabel(declarations: SourceDeclarations, document: DocumentMetadata): string | null {
  return declarations.get(document.sourceType)?.documentDetailLine?.(document) ?? null;
}

export interface SnippetPart {
  text: string;
  match: boolean;
}

export function snippetParts(raw: string): SnippetPart[] {
  const snippet = markdownToPlainText(raw.replaceAll('</mark><mark>', ''));
  const parts: SnippetPart[] = [];
  const pattern = /<mark>([\s\S]*?)<\/mark>/gu;
  let last = 0;
  for (const match of snippet.matchAll(pattern)) {
    if (match.index > last) parts.push({ text: snippet.slice(last, match.index), match: false });
    parts.push({ text: match[1] ?? '', match: true });
    last = match.index + match[0].length;
  }
  if (last < snippet.length) parts.push({ text: snippet.slice(last), match: false });
  return parts.filter((part) => part.text !== '');
}

export type PageItem = number | 'gap';

export const MAX_PAGES_WITHOUT_GAPS = 7;

export function pageItems(current: number, totalPages: number): PageItem[] {
  if (totalPages <= MAX_PAGES_WITHOUT_GAPS) return Array.from({ length: totalPages }, (_, index) => index + 1);
  const pages = new Set([1, totalPages, current - 1, current, current + 1].filter((page) => page >= 1 && page <= totalPages));
  const items: PageItem[] = [];
  let previous: number | null = null;
  for (const page of [...pages].sort((left, right) => left - right)) {
    if (previous !== null && page - previous > 1) items.push('gap');
    items.push(page);
    previous = page;
  }
  return items;
}

export function totalPages(total: number): number {
  return Math.max(1, Math.ceil(total / DOCUMENTS_PAGE_SIZE));
}

export function readerPath(id: string): string {
  return `/documents/${encodeURIComponent(id)}`;
}

export const NEW_NOTE_PATH = '/documents/new';

export function isNewNotePath(pathname: string): boolean {
  return pathname.replace(/\/$/u, '') === NEW_NOTE_PATH;
}

export function readerIdForPath(pathname: string): string | null {
  const match = /^\/documents\/([^/]+)\/?$/u.exec(pathname);
  if (!match?.[1] || isNewNotePath(pathname)) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function pageWithRows(page: number, rowsOnPage: number, total: number): number {
  return rowsOnPage === 0 && page > 1 ? Math.min(page - 1, totalPages(total)) : page;
}

export function sourceUrlOfDocumentId(declarations: SourceDeclarations, id: string): string | null {
  const separator = id.indexOf(':');
  if (separator < 0) return null;
  const item = declarations.get(id.slice(0, separator))?.item;
  const key = id.slice(separator + 1);
  return item?.urlForKey && item.keyPattern.test(key) ? item.urlForKey(key) : null;
}
