// Broken, rewriting frontmatter on edit drops custom fields, breaks YAML aliases, alters untouched body bytes, or shifts unrelated lines in App-written documents.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDocument as parseYamlDocument, stringify } from 'yaml';
import { editDocumentText, editFrontmatter, type DocumentEdit } from '../../../../src/domain/vault/documents/document-edit.js';
import { documentRevision, parseDocument, parseTrashedDocument, serializeDocument } from '../../../../src/domain/vault/documents/document-file.js';
import type { ContentExtent, DocumentStatus } from '../../../../src/shared/documents/document-types.js';
import type { NewDocument } from '../../../../src/shared/documents/document-vault.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { propertyOptions } from '../../../support/property.js';

const ISO_TIMESTAMPS = [
  '2026-01-01T00:00:00.000Z',
  '2026-06-15T12:30:45.000Z',
  '2026-11-02T08:00:00.000Z',
  '2026-12-31T23:59:59.000Z',
] as const;

const statusArb: fc.Arbitrary<DocumentStatus> = fc.constantFrom('published', 'draft');
const timestampArb = fc.constantFrom(...ISO_TIMESTAMPS);

const yamlSafeStringArb = fc.oneof(
  fc.constantFrom(
    '',
    'Plain Title',
    '中文標題：含冒號',
    'It\'s "quoted"',
    '- leading dash',
    '# hash prefix',
    'true',
    '12345',
    'null',
    'value: with: colons',
    'line1\nline2',
    'has ---foo inside',
    '  leading and trailing  ',
  ),
  fc.string({ minLength: 1, maxLength: 32 }).filter((value) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)),
);

const singleLineTextArb = yamlSafeStringArb.filter((value) => !value.includes('\n') && !value.includes('\r'));

const frontmatterArb: fc.Arbitrary<string> = fc.record({
  flow: fc.boolean(),
  title: fc.oneof(singleLineTextArb, fc.constant<string | undefined>(undefined)),
  hasStatus: fc.boolean(),
  emptyStatus: fc.boolean(),
  status: statusArb,
  hasCollectedAt: fc.boolean(),
  hasUpdatedAt: fc.boolean(),
  emptyUpdatedAt: fc.boolean(),
  hasDeletedAt: fc.boolean(),
  extraRoot: fc.dictionary(
    fc.constantFrom('aliases', 'custom_tag', 'rating', '中文備註'),
    fc.oneof(singleLineTextArb, fc.integer({ min: 0, max: 100 }), fc.array(singleLineTextArb, { maxLength: 2 })),
    { maxKeys: 3 },
  ),
  extraCollector: fc.dictionary(
    fc.constantFrom('note', 'origin', 'subtitle', '自訂欄位'),
    fc.oneof(singleLineTextArb, fc.record({ language_code: fc.constantFrom('zh-Hant', 'en'), kind: fc.constantFrom('manual', 'auto') })),
    { maxKeys: 3 },
  ),
}).map((spec) => {
  const collector: Record<string, unknown> = spec.hasDeletedAt && !spec.hasCollectedAt && !spec.hasUpdatedAt && Object.keys(spec.extraCollector).length === 0
    ? { deleted_at: '2026-03-01T00:00:00.000Z' }
    : {
      id: 'youtube:prop0001',
      source: 'youtube',
      source_id: 'prop0001',
      ...(spec.hasCollectedAt ? { collected_at: '2026-01-01T00:00:00.000Z' } : {}),
      ...(spec.hasUpdatedAt ? { updated_at: spec.emptyUpdatedAt ? null : '2026-02-01T00:00:00.000Z' } : {}),
      ...spec.extraCollector,
      ...(spec.hasDeletedAt ? { deleted_at: '2026-03-01T00:00:00.000Z' } : {}),
    };

  const root: Record<string, unknown> = {
    type: 'Transcript',
    title: spec.title ?? null,
    ...(spec.hasStatus ? { status: spec.emptyStatus ? null : spec.status } : {}),
    ...spec.extraRoot,
    collector,
  };

  return spec.flow ? JSON.stringify(root) : stringify(root, { lineWidth: 0 }).trimEnd();
}).filter((yaml) => {
  const parsed = parseYamlDocument(yaml);
  return parsed.errors.length === 0 && !/(?:^|\n)---(?:\n|$)/u.test(yaml);
});

const documentEditArb: fc.Arbitrary<DocumentEdit> = fc.record({
  title: fc.option(yamlSafeStringArb, { nil: undefined }),
  status: fc.option(statusArb, { nil: undefined }),
  updatedAt: fc.option(timestampArb, { nil: undefined }),
  deletedAt: fc.oneof(fc.constant(undefined), fc.constant(null), timestampArb),
}).map((raw) => {
  const edit: DocumentEdit = {};
  if (raw.title !== undefined) edit.title = raw.title;
  if (raw.status !== undefined) edit.status = raw.status;
  if (raw.updatedAt !== undefined) edit.updatedAt = raw.updatedAt;
  if (raw.deletedAt !== undefined) edit.deletedAt = raw.deletedAt;
  return edit;
});

function referenceRewrite(frontmatter: string, edit: DocumentEdit): unknown {
  const doc = parseYamlDocument(frontmatter);
  if (edit.title !== undefined) doc.set('title', edit.title);
  if (edit.status !== undefined) doc.set('status', edit.status);
  if (edit.updatedAt !== undefined) doc.setIn(['collector', 'updated_at'], edit.updatedAt);
  if (edit.deletedAt === null) doc.deleteIn(['collector', 'deleted_at']);
  else if (edit.deletedAt !== undefined) doc.setIn(['collector', 'deleted_at'], edit.deletedAt);
  return parseYamlDocument(doc.toString({ lineWidth: 0 }).trimEnd()).toJS();
}

function stripChangedLines(text: string, patterns: readonly RegExp[]): string {
  return text.split('\n').filter((line) => !patterns.some((pattern) => pattern.test(line))).join('\n');
}

describe('editFrontmatter properties', () => {
  it('always produces valid YAML isomorphic to a full rewrite with zero loss of untouched or custom keys', async () => {
    await fc.assert(
      fc.property(frontmatterArb, documentEditArb, (yaml, edit) => {
        const actual = editFrontmatter(yaml, edit);
        const parsed = parseYamlDocument(actual);
        expect(parsed.errors).toEqual([]);
        expect(parsed.toJS()).toEqual(referenceRewrite(yaml, edit));
      }),
      propertyOptions(100),
    );
  });

  it('preserves body bytes verbatim when editDocumentText only edits frontmatter fields', async () => {
    const bodyArb = fc.constantFrom(
      '\n正文第一段。\n\n---\n\n第二段沒有尾換行',
      '\n\n**粗體** 與 `code`\n',
      '',
    );
    await fc.assert(
      fc.property(frontmatterArb, documentEditArb, bodyArb, (yaml, edit, body) => {
        const source = `---\n${yaml}\n---\n${body}`;
        const updated = editDocumentText(source, edit);
        expect(updated).not.toBeNull();
        if (updated === null) return;
        expect(updated.endsWith(`\n---\n${body}`)).toBe(true);
        const editedFrontmatter = updated.slice(4, updated.length - `\n---\n${body}`.length);
        const parsed = parseYamlDocument(editedFrontmatter);
        expect(parsed.errors).toEqual([]);
        expect(parsed.toJS()).toEqual(referenceRewrite(yaml, edit));
      }),
      propertyOptions(100),
    );
  });

  it('expands anchored title aliases so mutating title preserves the aliased sibling value', () => {
    const source = [
      'type: Transcript',
      'title: &t old',
      'other: *t',
      'collector:',
      '  id: youtube:x',
      '  collected_at: 2026-01-01T00:00:00.000Z',
    ].join('\n');
    const edited = editFrontmatter(source, { title: 'new' });
    const parsed = parseYamlDocument(edited);
    expect(parsed.errors).toEqual([]);
    expect(parsed.toJS()).toEqual({
      type: 'Transcript',
      title: 'new',
      other: 'old',
      collector: {
        id: 'youtube:x',
        collected_at: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  it('resolves aliases cleanly instead of throwing when removing an anchored deleted_at or mutating an anchored collector', () => {
    const deletedAlias = [
      'type: Transcript',
      'title: old',
      'collector:',
      '  id: youtube:x',
      '  deleted_at: &d 2026-01-01T00:00:00.000Z',
      'other: *d',
    ].join('\n');
    const editedDeleted = editFrontmatter(deletedAlias, { deletedAt: null });
    expect(parseYamlDocument(editedDeleted).errors).toEqual([]);
    expect(parseYamlDocument(editedDeleted).toJS()).toEqual({
      type: 'Transcript',
      title: 'old',
      collector: { id: 'youtube:x' },
      other: '2026-01-01T00:00:00.000Z',
    });

    const collectorAlias = [
      'type: Transcript',
      'title: old',
      'collector: &c',
      '  id: youtube:x',
      '  deleted_at: 2026-01-01T00:00:00.000Z',
      'snapshot: *c',
    ].join('\n');
    const editedCollector = editFrontmatter(collectorAlias, { deletedAt: null, updatedAt: '2026-02-01T00:00:00.000Z' });
    expect(parseYamlDocument(editedCollector).errors).toEqual([]);
    expect(parseYamlDocument(editedCollector).toJS()).toEqual({
      type: 'Transcript',
      title: 'old',
      collector: { id: 'youtube:x', updated_at: '2026-02-01T00:00:00.000Z' },
      snapshot: { id: 'youtube:x', deleted_at: '2026-01-01T00:00:00.000Z' },
    });
  });
});

describe('document-file serializeDocument and parseDocument properties', () => {
  const nonEmptySafeStringArb = yamlSafeStringArb.filter((value) => value.length > 0);
  const bodyMarkdownArb = fc.array(
    fc.constantFrom(
      '第一段內容',
      '## 小標',
      '---',
      '- 項目一\n- 項目二',
      '```js\nconsole.log("---");\n```',
      '帶有 **粗體** 與 `code` 的段落',
    ),
    { minLength: 0, maxLength: 4 },
  ).map((parts) => parts.join('\n\n'));

  const newDocSpecArb = fc.record({
    sourceType: fc.constantFrom<'youtube' | 'rss' | 'web' | 'note' | 'file'>('youtube', 'rss', 'web', 'note', 'file'),
    key: fc.stringMatching(/^[0-9a-f]{16}$/u),
    sourceUrl: fc.option(fc.constantFrom('https://example.com/a', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'), { nil: null }),
    title: yamlSafeStringArb,
    publisher: fc.option(
      fc.record({
        id: fc.option(fc.stringMatching(/^[A-Za-z0-9_-]{2,12}$/u), { nil: null }),
        name: nonEmptySafeStringArb,
      }),
      { nil: null },
    ),
    publishedAt: fc.option(timestampArb, { nil: null }),
    collectedAt: timestampArb,
    status: statusArb,
    contentExtent: fc.constantFrom<ContentExtent>('full', 'summary'),
    languageCode: fc.constantFrom('zh-Hant', 'en', 'ja'),
    languageName: fc.option(fc.constantFrom('Chinese (Traditional)', 'English', 'Japanese'), { nil: null }),
    subtitleKind: fc.constantFrom<'manual' | 'automatic'>('manual', 'automatic'),
    fileName: fc.constantFrom('report.pdf', 'notes.md', '季度簡報.pptx'),
    originalFormat: fc.constantFrom('.pdf', '.md', '.pptx'),
    sizeBytes: fc.integer({ min: 1, max: 50_000_000 }),
    bodyMarkdown: bodyMarkdownArb,
  }).map((spec) => {
    const key = spec.sourceType === 'youtube' ? spec.key.slice(0, 11) : spec.key;
    const details = spec.sourceType === 'youtube'
      ? { languageCode: spec.languageCode, languageName: spec.languageName, subtitleKind: spec.subtitleKind }
      : spec.sourceType === 'file'
        ? { fileName: spec.fileName, originalFormat: spec.originalFormat, sizeBytes: spec.sizeBytes }
        : null;
    const capture: NewDocument = {
      sourceType: spec.sourceType,
      key,
      sourceUrl: spec.sourceType === 'note' || spec.sourceType === 'file' ? null : spec.sourceUrl,
      title: spec.title,
      publisher: spec.sourceType === 'note' || spec.sourceType === 'file' ? null : spec.publisher,
      publishedAt: spec.sourceType === 'note' || spec.sourceType === 'file' ? null : spec.publishedAt,
      contentExtent: spec.contentExtent,
      details,
      bodyMarkdown: spec.bodyMarkdown,
    };
    return {
      capture,
      definition: PRODUCT_SOURCES.require(spec.sourceType),
      id: `${spec.sourceType}:${key}`,
      status: spec.status,
      collectedAt: spec.collectedAt,
    };
  });

  it('round-trips serialized documents through parseDocument without losing fields or body', async () => {
    await fc.assert(
      fc.property(newDocSpecArb, ({ capture, definition, id, status, collectedAt }) => {
        const text = serializeDocument(definition, capture, id, { status, collectedAt });
        const parsed = parseDocument(PRODUCT_SOURCES, text);

        expect(parsed).toEqual({
          id,
          type: definition.item.documentType,
          sourceType: capture.sourceType,
          sourceId: capture.key,
          sourceUrl: capture.sourceUrl,
          title: capture.title,
          publisher: capture.publisher,
          publishedAt: capture.publishedAt,
          collectedAt,
          updatedAt: collectedAt,
          revision: documentRevision(text),
          status,
          contentExtent: capture.contentExtent,
          details: capture.details,
          bodyMarkdown: capture.bodyMarkdown.replace(/\r\n/gu, '\n').trim(),
        });
      }),
      propertyOptions(100),
    );
  });

  it('round-trips trash and restore metadata edits through parseTrashedDocument and parseDocument', async () => {
    await fc.assert(
      fc.property(newDocSpecArb, timestampArb, timestampArb, ({ capture, definition, id, status, collectedAt }, deletedAt, restoredAt) => {
        const original = serializeDocument(definition, capture, id, { status, collectedAt });

        const trashedText = editDocumentText(original, { deletedAt });
        expect(trashedText).not.toBeNull();
        if (trashedText === null) return;
        const trashed = parseTrashedDocument(PRODUCT_SOURCES, trashedText);
        expect(trashed.deletedAt).toBe(deletedAt);
        expect(trashed).not.toHaveProperty('revision');
        expect(trashed.title).toBe(capture.title);
        expect(trashed.bodyMarkdown).toBe(capture.bodyMarkdown.replace(/\r\n/gu, '\n').trim());

        const restoredText = editDocumentText(trashedText, { deletedAt: null, updatedAt: restoredAt });
        expect(restoredText).not.toBeNull();
        if (restoredText === null) return;
        const restored = parseDocument(PRODUCT_SOURCES, restoredText);
        expect(restored.updatedAt).toBe(restoredAt);
        expect(restored.revision).toBe(documentRevision(restoredText));
        expect(restored.title).toBe(capture.title);
        expect(restored.bodyMarkdown).toBe(capture.bodyMarkdown.replace(/\r\n/gu, '\n').trim());
        expect(() => parseTrashedDocument(PRODUCT_SOURCES, restoredText)).toThrow();
      }),
      propertyOptions(100),
    );
  });

  it('changes only the edited lines on App-written documents across status, title, trash and restore edits', async () => {
    const singleLineDocArb = newDocSpecArb.filter(({ capture }) => !capture.title.includes('\n'));
    await fc.assert(
      fc.property(
        singleLineDocArb,
        statusArb,
        singleLineTextArb,
        timestampArb,
        timestampArb,
        ({ capture, definition, id, status, collectedAt }, nextStatus, nextTitle, updatedAt, deletedAt) => {
          const original = serializeDocument(definition, capture, id, { status, collectedAt });

          const statusEdited = editDocumentText(original, { status: nextStatus, updatedAt });
          expect(statusEdited).not.toBeNull();
          if (statusEdited === null) return;
          expect(stripChangedLines(statusEdited, [/^status: /u, /^ {2}updated_at: /u]))
            .toBe(stripChangedLines(original, [/^status: /u, /^ {2}updated_at: /u]));

          const titleEdited = editDocumentText(original, { title: nextTitle, updatedAt });
          expect(titleEdited).not.toBeNull();
          if (titleEdited === null) return;
          expect(stripChangedLines(titleEdited, [/^title: /u, /^ {2}updated_at: /u]))
            .toBe(stripChangedLines(original, [/^title: /u, /^ {2}updated_at: /u]));

          const trashed = editDocumentText(original, { deletedAt });
          expect(trashed).not.toBeNull();
          if (trashed === null) return;
          expect(stripChangedLines(trashed, [/^ {2}deleted_at: /u])).toBe(original);

          const restored = editDocumentText(trashed, { deletedAt: null, updatedAt });
          expect(restored).not.toBeNull();
          if (restored === null) return;
          expect(stripChangedLines(restored, [/^ {2}updated_at: /u])).toBe(original);
        },
      ),
      propertyOptions(100),
    );
  });
});
