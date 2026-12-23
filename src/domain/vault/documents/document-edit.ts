import { isMap, isNode, isScalar, parseDocument, stringify, type Pair, type YAMLMap } from 'yaml';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { isRecord } from '../../../shared/lib/records.js';
import { splitFrontmatter } from './frontmatter.js';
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

export function editDocumentText(text: string, edit: DocumentEdit): string | null {
  const parts = splitFrontmatter(text);
  if (!parts) return null;
  const editedBody = edit.bodyMarkdown === undefined ? parts.body : keepUneditedBlocks(parts.body, edit.bodyMarkdown);
  return `---\n${editFrontmatter(parts.frontmatter, edit)}${parts.closingFence}${editedBody}`;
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
  const deletedPair = pairOf(collector, 'deleted_at');
  const updatedLine = edit.updatedAt !== undefined ? `updated_at: ${scalar(edit.updatedAt)}` : null;
  const updatedInsert = updatedLine !== null && !updatedPair
    ? lineAfter(frontmatter, collectedPair ?? collector.items.at(-1), updatedLine)
    : null;
  const deletedRemoval = edit.deletedAt === null && deletedPair
    ? lineRemoval(frontmatter, deletedPair)
    : null;
  const mergedRestore = updatedLine !== null && updatedInsert && deletedRemoval && deletedPair
    ? mergeAdjacentRestore(frontmatter, deletedPair, updatedInsert, deletedRemoval, updatedLine)
    : null;

  if (mergedRestore) {
    edits.push(mergedRestore);
  } else {
    if (edit.updatedAt !== undefined) {
      edits.push(updatedPair ? valueEdit(frontmatter, updatedPair, edit.updatedAt) : updatedInsert);
    }
    if (edit.deletedAt !== undefined) {
      if (edit.deletedAt === null) {
        if (deletedPair) edits.push(deletedRemoval);
      } else {
        edits.push(deletedPair ? valueEdit(frontmatter, deletedPair, edit.deletedAt)
          : lineAfter(frontmatter, (edit.updatedAt === undefined ? updatedPair : undefined) ?? collectedPair ?? collector.items.at(-1),
            `deleted_at: ${scalar(edit.deletedAt)}`));
      }
    }
  }
  const validEdits = edits.filter((textEdit): textEdit is TextEdit => textEdit !== null);
  if (validEdits.length !== edits.length) return rewritten(frontmatter, edit);

  let text = frontmatter;
  for (const textEdit of validEdits.sort((left, right) => right.start - left.start)) {
    text = `${text.slice(0, textEdit.start)}${textEdit.text}${text.slice(textEdit.end)}`;
  }
  return holds(frontmatter, text, edit) ? text : rewritten(frontmatter, edit);
}

function rewritten(frontmatter: string, edit: DocumentEdit): string {
  const expected = expectedValue(frontmatter, edit);
  const document = parseDocument(frontmatter);
  if (edit.title !== undefined) document.set('title', edit.title);
  if (edit.status !== undefined) document.set('status', edit.status);
  if (edit.updatedAt !== undefined) document.setIn(['collector', 'updated_at'], edit.updatedAt);
  if (edit.deletedAt === null) document.deleteIn(['collector', 'deleted_at']);
  else if (edit.deletedAt !== undefined) document.setIn(['collector', 'deleted_at'], edit.deletedAt);
  try {
    const candidate = document.toString({ lineWidth: 0 }).trimEnd();
    if (!expected.ok) return candidate;
    const parsed = parseYamlJs(candidate);
    if (parsed.ok && sameYamlValue(parsed.value, expected.value)) return candidate;
  } catch {
    if (!expected.ok) throw new Error('Frontmatter root must be a mapping');
  }
  return stringify(expected.value, { lineWidth: 0 }).trimEnd();
}

function holds(original: string, text: string, edit: DocumentEdit): boolean {
  const actual = parseYamlJs(text);
  if (!actual.ok) return false;
  const expected = expectedValue(original, edit);
  if (!expected.ok) return false;
  return sameYamlValue(actual.value, expected.value);
}

function expectedValue(original: string, edit: DocumentEdit): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const parsed = parseYamlJs(original);
  if (!parsed.ok || !isRecord(parsed.value)) return { ok: false };
  const next: Record<string, unknown> = { ...parsed.value };
  if (edit.title !== undefined) next.title = edit.title;
  if (edit.status !== undefined) next.status = edit.status;
  if (edit.updatedAt !== undefined || edit.deletedAt !== undefined) {
    const collector: Record<string, unknown> = isRecord(next.collector) ? { ...next.collector } : {};
    if (edit.updatedAt !== undefined) collector.updated_at = edit.updatedAt;
    if (edit.deletedAt === null) delete collector.deleted_at;
    else if (edit.deletedAt !== undefined) collector.deleted_at = edit.deletedAt;
    next.collector = collector;
  }
  return { ok: true, value: next };
}

function parseYamlJs(text: string): { ok: true; value: unknown } | { ok: false } {
  const document = parseDocument(text);
  if (document.errors.length > 0) return { ok: false };
  try {
    return { ok: true, value: document.toJS() };
  } catch {
    return { ok: false };
  }
}

function sameYamlValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameYamlValue(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && sameYamlValue(left[key], right[key]));
  }
  return false;
}

function mergeAdjacentRestore(
  source: string,
  deletedPair: Pair,
  updatedInsert: TextEdit,
  deletedRemoval: TextEdit,
  line: string,
): TextEdit | null {
  if (updatedInsert.start < deletedRemoval.start || updatedInsert.start > deletedRemoval.end) return null;
  const keyStart = isScalar(deletedPair.key) ? deletedPair.key.range?.[0] : undefined;
  if (keyStart === undefined) return null;
  const lineStart = source.lastIndexOf('\n', keyStart - 1) + 1;
  const indent = source.slice(lineStart, keyStart);
  const trailingNewline = source.indexOf('\n', keyStart) >= 0 ? '\n' : '';
  return { start: lineStart, end: deletedRemoval.end, text: `${indent}${line}${trailingNewline}` };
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
