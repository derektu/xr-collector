// Broken, in-place frontmatter edits or document serialization drop custom fields, corrupt YAML structure, or diverge from full rewrite.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDocument as parseYamlDocument, stringify } from 'yaml';
import { editDocumentText, editFrontmatter, type DocumentEdit } from '../../../../src/domain/vault/documents/document-edit.js';
import { parseDocument, parseTrashedDocument, serializeDocument } from '../../../../src/domain/vault/documents/document-file.js';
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

interface BuiltFrontmatter {
  yaml: string;
  extraRootKeys: string[];
  extraCollectorKeys: string[];
}

function formatBlockEntry(indent: string, key: string, value: unknown, comment?: string): string {
  if (value === undefined) return `${indent}${key}:${comment ? `  ${comment}` : ''}`;
  const rendered = stringify(value, { lineWidth: 0 }).trimEnd();
  if (rendered.includes('\n')) {
    const indented = rendered.split('\n').map((line) => `${indent}  ${line}`).join('\n');
    return `${indent}${key}:\n${indented}`;
  }
  return `${indent}${key}: ${rendered}${comment ? `  ${comment}` : ''}`;
}

const frontmatterArb: fc.Arbitrary<BuiltFrontmatter> = fc.record({
  indent: fc.constantFrom('  ', '    '),
  flow: fc.boolean(),
  title: fc.oneof(singleLineTextArb, fc.constant<string | undefined>(undefined)),
  hasStatus: fc.boolean(),
  emptyStatus: fc.boolean(),
  status: statusArb,
  hasCollectedAt: fc.boolean(),
  hasUpdatedAt: fc.boolean(),
  emptyUpdatedAt: fc.boolean(),
  hasDeletedAt: fc.boolean(),
  deletedAtLast: fc.boolean(),
  trailingNewline: fc.boolean(),
  withComments: fc.boolean(),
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
  orderSeed: fc.integer({ min: 0, max: 1000 }),
}).map((spec) => {
  const collectorEntries: Array<[string, unknown, string | undefined]> = spec.hasDeletedAt && !spec.hasCollectedAt && !spec.hasUpdatedAt && Object.keys(spec.extraCollector).length === 0
    ? [['deleted_at', '2026-03-01T00:00:00.000Z', spec.withComments ? '# trashed' : undefined]]
    : [
      ['id', 'youtube:prop0001', spec.withComments ? '# doc id' : undefined],
      ['source', 'youtube', undefined],
      ['source_id', 'prop0001', undefined],
    ];
  if (collectorEntries.length > 1) {
    if (spec.hasCollectedAt) collectorEntries.push(['collected_at', '2026-01-01T00:00:00.000Z', undefined]);
    if (spec.hasUpdatedAt) {
      collectorEntries.push(['updated_at', spec.emptyUpdatedAt ? undefined : '2026-02-01T00:00:00.000Z', undefined]);
    }
    for (const [key, value] of Object.entries(spec.extraCollector)) {
      collectorEntries.push([key, value, undefined]);
    }
    if (spec.hasDeletedAt) {
      collectorEntries.push(['deleted_at', '2026-03-01T00:00:00.000Z', spec.withComments ? '# trashed' : undefined]);
    }
  }
  if (!spec.deletedAtLast) {
    const shift = collectorEntries.length > 0 ? spec.orderSeed % collectorEntries.length : 0;
    collectorEntries.push(...collectorEntries.splice(0, shift));
  }

  const collectorObject: Record<string, unknown> = {};
  for (const [key, value] of collectorEntries) collectorObject[key] = value ?? null;

  const rootEntries: Array<[string, unknown, string | undefined]> = [
    ['type', 'Transcript', undefined],
    ['title', spec.title, spec.withComments ? '# title comment' : undefined],
  ];
  if (spec.hasStatus) {
    rootEntries.push(['status', spec.emptyStatus ? undefined : spec.status, spec.withComments ? '# status comment' : undefined]);
  }
  for (const [key, value] of Object.entries(spec.extraRoot)) {
    rootEntries.push([key, value, undefined]);
  }

  if (spec.flow) {
    const fullRoot: Record<string, unknown> = {};
    for (const [key, value] of rootEntries) fullRoot[key] = value ?? null;
    fullRoot.collector = collectorObject;
    const jsonLine = JSON.stringify(fullRoot);
    return {
      yaml: spec.trailingNewline ? `${jsonLine}\n` : jsonLine,
      extraRootKeys: Object.keys(spec.extraRoot),
      extraCollectorKeys: Object.keys(spec.extraCollector),
    };
  }

  const rootLines: string[] = [];
  if (spec.withComments) rootLines.push('# generated frontmatter');
  const collectorLineBlock = [
    'collector:',
    ...collectorEntries.map(([key, value, comment]) => formatBlockEntry(spec.indent, key, value, comment)),
  ].join('\n');

  const formattedRoots = rootEntries.map(([key, value, comment]) => formatBlockEntry('', key, value, comment));
  const insertAt = spec.deletedAtLast ? formattedRoots.length : spec.orderSeed % (formattedRoots.length + 1);
  formattedRoots.splice(insertAt, 0, collectorLineBlock);
  rootLines.push(...formattedRoots);

  const yaml = rootLines.join('\n') + (spec.trailingNewline ? '\n' : '');
  return {
    yaml,
    extraRootKeys: Object.keys(spec.extraRoot),
    extraCollectorKeys: Object.keys(spec.extraCollector),
  };
}).filter(({ yaml }) => {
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

describe('editFrontmatter properties', () => {
  it('always produces valid YAML isomorphic to a full AST rewrite with zero loss of untouched or custom keys', async () => {
    await fc.assert(
      fc.property(frontmatterArb, documentEditArb, ({ yaml }, edit) => {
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
      fc.property(frontmatterArb, documentEditArb, bodyArb, ({ yaml }, edit, body) => {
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

  it('restores deleted_at with updatedAt in place for both last-line and mid-collector positions without reformatting flow collections or comments', async () => {
    await fc.assert(
      fc.property(timestampArb, timestampArb, fc.boolean(), fc.boolean(), (deletedAt, updatedAt, hasCollectedAt, hasTrailingFields) => {
        const lines = [
          'type: Transcript',
          '# kept comment',
          "title: 'single'",
          'tags: [a, b]',
          'collector:',
          '  id: youtube:prop0001',
          ...(hasCollectedAt ? ['  collected_at: 2026-01-01T00:00:00.000Z'] : []),
          `  deleted_at: ${deletedAt}`,
          ...(hasTrailingFields ? ['  content_extent: full', '  source_tags: []'] : []),
        ];
        const source = lines.join('\n');
        const edited = editFrontmatter(source, { deletedAt: null, updatedAt });
        expect(edited).toContain('# kept comment');
        expect(edited).toContain('tags: [a, b]');
        expect(parseYamlDocument(edited).toJS()).toEqual(referenceRewrite(source, { deletedAt: null, updatedAt }));
      }),
      propertyOptions(100),
    );
  });

  it('rejects in-place replacement when mutating an anchored title would silently alter an aliased sibling key', () => {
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

  it('resolves aliases cleanly instead of throwing when removing an anchored deleted_at referenced elsewhere', () => {
    const source = [
      'type: Transcript',
      'title: old',
      'collector:',
      '  id: youtube:x',
      '  deleted_at: &d 2026-01-01T00:00:00.000Z',
      'other: *d',
    ].join('\n');
    const edited = editFrontmatter(source, { deletedAt: null });
    const parsed = parseYamlDocument(edited);
    expect(parsed.errors).toEqual([]);
    expect(parsed.toJS()).toEqual({
      type: 'Transcript',
      title: 'old',
      collector: { id: 'youtube:x' },
      other: '2026-01-01T00:00:00.000Z',
    });
  });
});

describe('document-file serializeDocument and parseDocument properties', () => {
  const noteDefinition = PRODUCT_SOURCES.require('note');
  const youtubeDefinition = PRODUCT_SOURCES.require('youtube');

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
    sourceType: fc.constantFrom<'note' | 'youtube'>('note', 'youtube'),
    key: fc.stringMatching(/^[a-zA-Z0-9_-]{4,12}$/u),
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
    bodyMarkdown: bodyMarkdownArb,
  });

  it('round-trips serialized documents through parseDocument without losing fields or body', async () => {
    await fc.assert(
      fc.property(newDocSpecArb, (spec) => {
        const definition = spec.sourceType === 'youtube' ? youtubeDefinition : noteDefinition;
        const details = spec.sourceType === 'youtube'
          ? { languageCode: spec.languageCode, languageName: spec.languageName, subtitleKind: spec.subtitleKind }
          : null;
        const capture: NewDocument = {
          sourceType: spec.sourceType,
          key: spec.key,
          sourceUrl: spec.sourceUrl,
          title: spec.title,
          publisher: spec.publisher,
          publishedAt: spec.publishedAt,
          contentExtent: spec.contentExtent,
          details,
          bodyMarkdown: spec.bodyMarkdown,
        };
        const id = `${spec.sourceType}:${spec.key}`;
        const text = serializeDocument(definition, capture, id, { status: spec.status, collectedAt: spec.collectedAt });
        const parsed = parseDocument(PRODUCT_SOURCES, text);

        expect(parsed).toEqual({
          id,
          type: definition.item.documentType,
          sourceType: spec.sourceType,
          sourceId: spec.key,
          sourceUrl: spec.sourceUrl,
          title: spec.title,
          publisher: spec.publisher,
          publishedAt: spec.publishedAt,
          collectedAt: spec.collectedAt,
          updatedAt: spec.collectedAt,
          status: spec.status,
          contentExtent: spec.contentExtent,
          details,
          bodyMarkdown: spec.bodyMarkdown.replace(/\r\n/gu, '\n').trim(),
        });
      }),
      propertyOptions(100),
    );
  });

  it('round-trips trash and restore metadata edits through parseTrashedDocument and parseDocument', async () => {
    await fc.assert(
      fc.property(newDocSpecArb, timestampArb, timestampArb, (spec, deletedAt, restoredAt) => {
        const definition = spec.sourceType === 'youtube' ? youtubeDefinition : noteDefinition;
        const details = spec.sourceType === 'youtube'
          ? { languageCode: spec.languageCode, languageName: spec.languageName, subtitleKind: spec.subtitleKind }
          : null;
        const id = `${spec.sourceType}:${spec.key}`;
        const original = serializeDocument(definition, {
          sourceType: spec.sourceType,
          key: spec.key,
          sourceUrl: spec.sourceUrl,
          title: spec.title,
          publisher: spec.publisher,
          publishedAt: spec.publishedAt,
          contentExtent: spec.contentExtent,
          details,
          bodyMarkdown: spec.bodyMarkdown,
        }, id, { status: spec.status, collectedAt: spec.collectedAt });

        const trashedText = editDocumentText(original, { deletedAt });
        expect(trashedText).not.toBeNull();
        if (trashedText === null) return;
        const trashed = parseTrashedDocument(PRODUCT_SOURCES, trashedText);
        expect(trashed.deletedAt).toBe(deletedAt);
        expect(trashed.title).toBe(spec.title);
        expect(trashed.bodyMarkdown).toBe(spec.bodyMarkdown.replace(/\r\n/gu, '\n').trim());

        const restoredText = editDocumentText(trashedText, { deletedAt: null, updatedAt: restoredAt });
        expect(restoredText).not.toBeNull();
        if (restoredText === null) return;
        const restored = parseDocument(PRODUCT_SOURCES, restoredText);
        expect(restored.updatedAt).toBe(restoredAt);
        expect(restored.title).toBe(spec.title);
        expect(restored.bodyMarkdown).toBe(spec.bodyMarkdown.replace(/\r\n/gu, '\n').trim());
        expect(() => parseTrashedDocument(PRODUCT_SOURCES, restoredText)).toThrow();
      }),
      propertyOptions(100),
    );
  });
});
