import type { DocumentStatusChange } from '../../../shared/api/api-routes.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { findUnknownKey, isRecord } from '../../../shared/lib/records.js';
import type { DocumentContentEdit, DocumentFilter, DocumentStatus, NewNote } from '../../../shared/documents/document-types.js';
import { parseDocumentStatus } from '../../../shared/documents/document-status.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';

const MAX_CURSOR_LENGTH = 500;
const ENABLED_FIELDS = new Set(['enabled']);

export function singleValues(query: Record<string, unknown>): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(query)) {
    if (typeof value !== 'string') {
      throw new CollectorError('invalid_request', '每個查詢參數只能提供一個值。');
    }
    values[key] = value;
  }
  return values;
}

export function allowedQuery(
  query: Record<string, unknown>,
  allowed: ReadonlySet<string> | ((key: string) => boolean),
): Record<string, string | undefined> {
  const values = singleValues(query);
  const unknown = findUnknownKey(values, allowed);
  if (unknown !== null) throw new CollectorError('invalid_request', `不支援的查詢參數：${unknown || '""'}`);
  return values;
}

export function optionalCursor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === '' || value.length > MAX_CURSOR_LENGTH) {
    throw new CollectorError('invalid_request', '分頁位置無效。');
  }
  return value;
}

export function optionalInstant(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isInstant(value)) throw new CollectorError('invalid_request', `${name} 必須是帶時區的 ISO 時間。`);
  return value;
}

export function requestedEnabled(body: unknown, message = '請只提供 enabled，值必須是布林值。'): boolean {
  if (!isRecord(body)) throw new CollectorError('invalid_request', message);
  const unknown = findUnknownKey(body, ENABLED_FIELDS);
  if (unknown !== null) throw new CollectorError('invalid_request', `不支援的設定欄位：${unknown || '""'}`);
  if (typeof body.enabled !== 'boolean') throw new CollectorError('invalid_request', message);
  return body.enabled;
}

export function pagination(query: { offset?: string | undefined; limit?: string | undefined }): { offset: number; limit: number } {
  const parse = (value: string | undefined, fallback: number, min: number, max: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d+$/u.test(value)) {
      throw new CollectorError('invalid_request', '分頁參數必須是整數。');
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min || number > max) {
      throw new CollectorError('invalid_request', 'offset 必須介於 0 到 1000000，limit 必須介於 1 到 100。');
    }
    return number;
  };
  return { offset: parse(query.offset, 0, 0, 1_000_000), limit: parse(query.limit, 50, 1, 100) };
}

function isInstant(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && !Number.isNaN(Date.parse(value));
}

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

export function requestedStatus(value: unknown, fallback?: DocumentStatus): DocumentStatus {
  if (value === undefined && fallback !== undefined) return fallback;
  const status = parseDocumentStatus(value);
  if (!status) throw new CollectorError('invalid_request', 'status 只接受 draft 或 published。');
  return status;
}

function bodyFields(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function requestedTitle(title: unknown): string {
  if (typeof title !== 'string' || title.trim() === '' || /[\r\n]/u.test(title)) {
    throw new CollectorError('invalid_request', 'title 必須是不含換行、不是空白的文字。');
  }
  return title.trim();
}

function requestedRevision(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CollectorError('invalid_request', 'revision 必填：讀取文件時拿到的 revision。');
  }
  return value;
}

export function requestedStatusChange(body: unknown): DocumentStatusChange {
  const { status, revision } = bodyFields(body);
  return { status: requestedStatus(status), revision: requestedRevision(revision) };
}

export function requestedContentEdit(body: unknown): DocumentContentEdit {
  const { title, bodyMarkdown, status, revision } = bodyFields(body);
  const expectedRevision = requestedRevision(revision);
  const editedTitle = title === undefined ? undefined : requestedTitle(title);
  if (bodyMarkdown !== undefined && typeof bodyMarkdown !== 'string') throw new CollectorError('invalid_request', 'bodyMarkdown 必須是文字。');
  const editedStatus = status === undefined ? undefined : requestedStatus(status);
  if (title === undefined && bodyMarkdown === undefined && status === undefined) {
    throw new CollectorError('invalid_request', 'title、bodyMarkdown 與 status 至少要帶一個。');
  }
  return {
    ...(editedTitle !== undefined ? { title: editedTitle } : {}),
    ...(bodyMarkdown !== undefined ? { bodyMarkdown } : {}),
    ...(editedStatus !== undefined ? { status: editedStatus } : {}),
    revision: expectedRevision,
  };
}

export function requestedNote(body: unknown): NewNote {
  const { title, bodyMarkdown, status } = bodyFields(body);
  const noteTitle = requestedTitle(title);
  if (typeof bodyMarkdown !== 'string') throw new CollectorError('invalid_request', 'bodyMarkdown 必須是文字。');
  return { title: noteTitle, bodyMarkdown, status: requestedStatus(status, 'draft') };
}

export function documentFilter(sources: SourceRegistry, query: Record<string, string | undefined>): DocumentFilter {
  if (query.channel !== undefined) {
    throw new CollectorError('invalid_request', '不支援以頻道名稱篩選，請改用 sourceType 與 publisherId。');
  }
  const { sourceType, publisherId, status } = query;
  if (sourceType !== undefined && !sources.get(sourceType)) {
    throw new CollectorError('invalid_request', '不支援的 sourceType。');
  }
  if (publisherId !== undefined && (sourceType === undefined || publisherId === '' || publisherId.length > 200)) {
    throw new CollectorError('invalid_request', 'publisherId 需要搭配 sourceType，且長度須在 1 到 200 之間。');
  }
  return {
    ...(sourceType ? { sourceType } : {}),
    ...(publisherId ? { publisherId } : {}),
    ...(status !== undefined ? { status: requestedStatus(status) } : {}),
  };
}
