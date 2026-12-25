// Broken, collecting an item captures duplicates or deleted items again, hides search index failures, or loses track of a save across a restart.
import { describe, expect, it, vi } from 'vitest';
import { ItemCapturer } from '../../../src/domain/sources/item-capture.js';
import type { DocumentCollector, IndexOutcome, SaveIntent } from '../../../src/shared/documents/document-collector.js';
import type { DocumentKey, SavedDocument } from '../../../src/shared/documents/document-types.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type {
  CapturedDocument,
  CapturedItem,
  ItemRef,
  RequestContext,
  UrlCollectingPlugin,
} from '../../../src/shared/sources/source-contract.js';

const ITEM_REF: ItemRef = { key: 'item-1', url: 'https://example.test/items/item-1', title: null };

function savedDocument(overrides: Partial<SavedDocument> = {}): SavedDocument {
  return {
    id: 'test:item-1',
    type: 'Article',
    sourceType: 'test',
    sourceId: 'item-1',
    title: 'Saved Title',
    sourceUrl: ITEM_REF.url,
    publisher: { id: 'pub-1', name: 'Publisher' },
    publishedAt: '2026-10-15T00:00:00.000Z',
    collectedAt: '2026-10-15T01:00:00.000Z',
    updatedAt: '2026-10-15T01:00:00.000Z',
    revision: 'rev-test',
    status: 'published',
    contentExtent: 'full',
    details: null,
    bodyMarkdown: 'Body text',
    ...overrides,
  };
}

function capturedItem(overrides: Partial<CapturedItem> = {}): CapturedItem {
  return {
    key: 'item-1',
    sourceUrl: ITEM_REF.url,
    title: 'Captured Title',
    publisher: { id: 'pub-1', name: 'Publisher' },
    publishedAt: '2026-10-15T00:00:00.000Z',
    bodyMarkdown: 'Body text',
    contentExtent: 'full',
    details: null,
    ...overrides,
  };
}

function makePlugin(captureItem: (ref: ItemRef, context: RequestContext) => Promise<CapturedItem>): UrlCollectingPlugin {
  return {
    id: 'test',
    label: 'Test',
    icon: 'test',
    item: { noun: '項目', measureWord: '篇', keyPattern: /^[\w-]+$/u, documentType: 'Article' },
    frontmatter: { write: () => ({}), read: () => null },
    urlCollection: {
      kinds: [],
      requiresLogin: false,
      prompts: {
        anyInputHint: '', itemInputHint: '', subscriptionInputHint: '',
        itemPlaceholder: '', subscriptionPlaceholder: '', itemCardText: '',
      },
      jobKindNames: { item: 'item' },
      owns: () => true,
      classify: () => ({ kind: 'item', ref: ITEM_REF }),
      parseItem: () => ITEM_REF,
      classifyFailure: () => 'skip',
      pacing: null,
      captureItem,
    },
  };
}

function makeDocuments(overrides: Partial<DocumentCollector> = {}): DocumentCollector {
  return {
    findExisting: vi.fn(async (_key: DocumentKey) => null),
    isKnown: vi.fn(async (_key: DocumentKey) => false),
    isDeletedFor: vi.fn(async (_key: DocumentKey, _intent: Pick<SaveIntent, 'explicitAt'>) => false),
    save: vi.fn(async (captured: CapturedDocument, _intent: SaveIntent) => ({
      document: savedDocument({ sourceId: captured.key, title: captured.title }),
    })),
    index: vi.fn(async (_document: SavedDocument): Promise<IndexOutcome> => ({ indexed: true })),
    ...overrides,
  };
}

describe('ItemCapturer', () => {
  it('captures, saves, and indexes a new item in order and invokes lifecycle hooks', async () => {
    const order: string[] = [];
    const captureItem = vi.fn(async (_ref: ItemRef, context: RequestContext) => {
      order.push(`capture:${context.publishedNotBefore ?? 'none'}:${context.subscription?.id ?? 'none'}`);
      return capturedItem();
    });
    const documents = makeDocuments({
      save: vi.fn(async (captured, intent) => {
        order.push(`save:${captured.sourceType}:${intent.status}:${intent.explicitAt ?? 'auto'}`);
        return { document: savedDocument({ title: captured.title }) };
      }),
      index: vi.fn(async (document): Promise<IndexOutcome> => {
        order.push(`index:${document.id}`);
        return { indexed: true };
      }),
    });
    const capturer = new ItemCapturer(makePlugin(captureItem), documents);
    const controller = new AbortController();

    const outcome = await capturer.capture(ITEM_REF, {
      explicitAt: '2026-10-15T01:00:00.000Z',
      documentStatus: 'draft',
      publishedNotBefore: '2026-10-01T00:00:00.000Z',
      subscription: { id: 'sub-1', title: 'Sub', url: 'https://example.test/sub-1' },
      signal: controller.signal,
      beforeSave: (item) => { order.push(`beforeSave:${item.title}`); return true; },
      onSaved: (document) => { order.push(`onSaved:${document.id}`); },
      beforeIndex: (document) => { order.push(`beforeIndex:${document.id}`); },
    });

    expect(outcome).toEqual({
      kind: 'captured',
      outcome: 'created',
      document: savedDocument({ title: 'Captured Title' }),
      indexed: true,
    });
    expect(outcome).not.toHaveProperty('indexMessage');
    expect(order).toEqual([
      'capture:2026-10-01T00:00:00.000Z:sub-1',
      'beforeSave:Captured Title',
      'save:test:draft:2026-10-15T01:00:00.000Z',
      'onSaved:test:item-1',
      'beforeIndex:test:item-1',
      'index:test:item-1',
    ]);
  });

  it('skips capture and save when the document already exists and reports existing', async () => {
    const captureItem = vi.fn(async () => capturedItem());
    const existing = savedDocument({ title: 'Already Saved' });
    const documents = makeDocuments({
      findExisting: vi.fn(async () => existing),
    });
    const beforeIndex = vi.fn();
    const capturer = new ItemCapturer(makePlugin(captureItem), documents);

    const outcome = await capturer.capture(ITEM_REF, { explicitAt: null, beforeIndex });

    expect(outcome).toEqual({ kind: 'captured', outcome: 'existing', document: existing, indexed: true });
    expect(captureItem).not.toHaveBeenCalled();
    expect(documents.save).not.toHaveBeenCalled();
    expect(beforeIndex).toHaveBeenCalledWith(existing);
    expect(documents.index).toHaveBeenCalledWith(existing);
  });

  it('reports created when resuming an item that was already saved earlier', async () => {
    const captureItem = vi.fn(async () => capturedItem());
    const existing = savedDocument({ title: 'Saved Before Crash' });
    const documents = makeDocuments({
      findExisting: vi.fn(async () => existing),
    });
    const capturer = new ItemCapturer(makePlugin(captureItem), documents);

    const outcome = await capturer.capture(ITEM_REF, { explicitAt: null, savedEarlier: true });

    expect(outcome).toEqual({ kind: 'captured', outcome: 'created', document: existing, indexed: true });
    expect(captureItem).not.toHaveBeenCalled();
    expect(documents.save).not.toHaveBeenCalled();
    expect(documents.index).toHaveBeenCalledWith(existing);
  });

  it('skips without capturing when the document was deleted for this request', async () => {
    const captureItem = vi.fn(async () => capturedItem());
    const documents = makeDocuments({
      isDeletedFor: vi.fn(async () => true),
    });
    const capturer = new ItemCapturer(makePlugin(captureItem), documents);

    const outcome = await capturer.capture(ITEM_REF, { explicitAt: null });

    expect(outcome).toEqual({ kind: 'skipped', reason: 'deleted' });
    expect(captureItem).not.toHaveBeenCalled();
    expect(documents.save).not.toHaveBeenCalled();
    expect(documents.index).not.toHaveBeenCalled();
  });

  it('translates out_of_range and document_deleted errors into skipped outcomes', async () => {
    const outOfRangeCapturer = new ItemCapturer(
      makePlugin(async () => { throw new CollectorError('out_of_range', '超出收集範圍。'); }),
      makeDocuments(),
    );
    expect(await outOfRangeCapturer.capture(ITEM_REF, { explicitAt: null })).toEqual({
      kind: 'skipped',
      reason: 'out_of_range',
    });

    const deletedOnSaveCapturer = new ItemCapturer(
      makePlugin(async () => capturedItem()),
      makeDocuments({
        save: vi.fn(async () => { throw new CollectorError('document_deleted', '文件已刪除。'); }),
      }),
    );
    expect(await deletedOnSaveCapturer.capture(ITEM_REF, { explicitAt: null })).toEqual({
      kind: 'skipped',
      reason: 'deleted',
    });

    const deletedOnIndexCapturer = new ItemCapturer(
      makePlugin(async () => capturedItem()),
      makeDocuments({
        index: vi.fn(async (): Promise<IndexOutcome> => ({ indexed: false, deleted: true })),
      }),
    );
    expect(await deletedOnIndexCapturer.capture(ITEM_REF, { explicitAt: null })).toEqual({
      kind: 'skipped',
      reason: 'deleted',
    });
  });

  it('keeps the saved document and surfaces the index error message when indexing fails', async () => {
    const documents = makeDocuments({
      index: vi.fn(async (): Promise<IndexOutcome> => ({ indexed: false, message: 'search index unavailable' })),
    });
    const capturer = new ItemCapturer(makePlugin(async () => capturedItem()), documents);

    const outcome = await capturer.capture(ITEM_REF, { explicitAt: null });

    expect(outcome).toEqual({
      kind: 'captured',
      outcome: 'created',
      document: savedDocument({ title: 'Captured Title' }),
      indexed: false,
      indexMessage: 'search index unavailable',
    });
  });

  it('stops before saving when beforeSave returns false', async () => {
    const documents = makeDocuments();
    const capturer = new ItemCapturer(makePlugin(async () => capturedItem()), documents);

    const outcome = await capturer.capture(ITEM_REF, {
      explicitAt: null,
      beforeSave: () => false,
    });

    expect(outcome).toEqual({ kind: 'aborted' });
    expect(documents.save).not.toHaveBeenCalled();
    expect(documents.index).not.toHaveBeenCalled();
  });

  it('rethrows unexpected capture errors unchanged', async () => {
    const failure = new CollectorError('network_error', '連線失敗。');
    const capturer = new ItemCapturer(
      makePlugin(async () => { throw failure; }),
      makeDocuments(),
    );

    await expect(capturer.capture(ITEM_REF, { explicitAt: null })).rejects.toBe(failure);
  });
});
