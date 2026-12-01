import { isMap, isNode, isScalar, parseDocument, stringify, type Pair, type YAMLMap } from 'yaml';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { keepUneditedBlocks } from './markdown-blocks.js';

export interface DocumentEdit {
  title?: string;
  bodyMarkdown?: string;
  status?: DocumentStatus;
  updatedAt?: string;
  deletedAt?: string | null;
}

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

const DOCUMENT_FILE = /^---\n([\s\S]*?)\n---/u;
const CLOSING_FENCE = '\n---\n';

export function editDocumentText(text: string, edit: DocumentEdit): string | null {
  const frontmatter = text.match(DOCUMENT_FILE)?.[1];
  if (frontmatter === undefined) return null;
  const rest = text.slice(4 + frontmatter.length);
  const fence = rest.startsWith(CLOSING_FENCE) ? CLOSING_FENCE : rest.slice(0, 4);
  const body = rest.slice(fence.length);
  const editedBody = edit.bodyMarkdown === undefined ? body : keepUneditedBlocks(body, edit.bodyMarkdown);
  return `---\n${editFrontmatter(frontmatter, edit)}${fence}${editedBody}`;
}

export function editFrontmatter(frontmatter: string, edit: DocumentEdit): string {
  const root = parseDocument(frontmatter).contents;
  if (!isMap(root) || root.flow) return rewritten(frontmatter, edit);
  const collectorPair = pairOf(root, 'collector');
  if (!collectorPair || !isMap(collectorPair.value) || collectorPair.value.flow) return rewritten(frontmatter, edit);
  const collector = collectorPair.value;
  const edits: Array<TextEdit | null> = [];

  if (edit.title !== undefined) {
    const titlePair = pairOf(root, 'title');
    edits.push(titlePair ? valueEdit(frontmatter, titlePair, edit.title) : null);
  }
  if (edit.status !== undefined) {
    const statusPair = pairOf(root, 'status');
    edits.push(statusPair ? valueEdit(frontmatter, statusPair, edit.status) : lineBefore(frontmatter, collectorPair, `status: ${scalar(edit.status)}`));
  }
  const updatedPair = pairOf(collector, 'updated_at');
  const collectedPair = pairOf(collector, 'collected_at');
  if (edit.updatedAt !== undefined) {
    edits.push(updatedPair ? valueEdit(frontmatter, updatedPair, edit.updatedAt)
      : lineAfter(frontmatter, collectedPair ?? collector.items.at(-1), `updated_at: ${scalar(edit.updatedAt)}`));
  }
  if (edit.deletedAt !== undefined) {
    const deletedPair = pairOf(collector, 'deleted_at');
    if (edit.deletedAt === null) {
      if (deletedPair) edits.push(lineRemoval(frontmatter, deletedPair));
    } else {
      edits.push(deletedPair ? valueEdit(frontmatter, deletedPair, edit.deletedAt)
        : lineAfter(frontmatter, (edit.updatedAt === undefined ? updatedPair : undefined) ?? collectedPair ?? collector.items.at(-1),
          `deleted_at: ${scalar(edit.deletedAt)}`));
    }
  }
  if (edits.some((textEdit) => textEdit === null)) return rewritten(frontmatter, edit);

  let text = frontmatter;
  for (const textEdit of (edits as TextEdit[]).sort((left, right) => right.start - left.start)) {
    text = `${text.slice(0, textEdit.start)}${textEdit.text}${text.slice(textEdit.end)}`;
  }
  return holds(text, edit) ? text : rewritten(frontmatter, edit);
}

function rewritten(frontmatter: string, edit: DocumentEdit): string {
  const document = parseDocument(frontmatter);
  if (edit.title !== undefined) document.set('title', edit.title);
  if (edit.status !== undefined) document.set('status', edit.status);
  if (edit.updatedAt !== undefined) document.setIn(['collector', 'updated_at'], edit.updatedAt);
  if (edit.deletedAt === null) document.deleteIn(['collector', 'deleted_at']);
  else if (edit.deletedAt !== undefined) document.setIn(['collector', 'deleted_at'], edit.deletedAt);
  return document.toString({ lineWidth: 0 }).trimEnd();
}

function holds(text: string, edit: DocumentEdit): boolean {
  const document = parseDocument(text);
  if (document.errors.length > 0) return false;
  const value = document.toJS() as { title?: unknown; status?: unknown; collector?: { updated_at?: unknown; deleted_at?: unknown } } | null;
  if (edit.title !== undefined && value?.title !== edit.title) return false;
  if (edit.status !== undefined && value?.status !== edit.status) return false;
  if (edit.updatedAt !== undefined && value?.collector?.updated_at !== edit.updatedAt) return false;
  if (edit.deletedAt === null) return value?.collector !== undefined && !('deleted_at' in value.collector);
  return edit.deletedAt === undefined || value?.collector?.deleted_at === edit.deletedAt;
}

function pairOf(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((pair) => isScalar(pair.key) && pair.key.value === key);
}

function valueEdit(source: string, pair: Pair, value: string): TextEdit | null {
  const range = isScalar(pair.value) ? pair.value.range : null;
  if (!range || range[0] === range[1] || source.slice(range[0], range[1]).includes('\n')) return null;
  return { start: range[0], end: range[1], text: scalar(value) };
}

function lineBefore(source: string, pair: Pair, line: string): TextEdit | null {
  const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
  if (keyStart === undefined) return null;
  const lineStart = source.lastIndexOf('\n', keyStart - 1) + 1;
  return { start: lineStart, end: lineStart, text: `${source.slice(lineStart, keyStart)}${line}\n` };
}

function lineAfter(source: string, pair: Pair | undefined, line: string): TextEdit | null {
  const keyStart = pair && isScalar(pair.key) ? pair.key.range?.[0] : undefined;
  const valueEnd = isNode(pair?.value) ? pair.value.range?.[1] : undefined;
  if (keyStart === undefined || valueEnd === undefined) return null;
  const indent = source.slice(source.lastIndexOf('\n', keyStart - 1) + 1, keyStart);
  const newline = source.indexOf('\n', Math.max(keyStart, valueEnd - 1));
  return newline < 0
    ? { start: source.length, end: source.length, text: `\n${indent}${line}` }
    : { start: newline + 1, end: newline + 1, text: `${indent}${line}\n` };
}

function lineRemoval(source: string, pair: Pair): TextEdit | null {
  const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
  const range = isScalar(pair.value) ? pair.value.range : null;
  if (keyStart === undefined || !range || source.slice(keyStart, range[1]).includes('\n')) return null;
  const lineStart = source.lastIndexOf('\n', keyStart - 1) + 1;
  const newline = source.indexOf('\n', range[1]);
  return newline < 0 ? { start: Math.max(0, lineStart - 1), end: source.length, text: '' } : { start: lineStart, end: newline + 1, text: '' };
}

function scalar(value: string): string {
  return stringify(value, { lineWidth: 0 }).trimEnd();
}
