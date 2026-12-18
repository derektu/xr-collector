import type { DocumentCollector } from '../../shared/documents/document-collector.js';
import type { DocumentStatus, SavedDocument } from '../../shared/documents/document-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type {
  CapturedItem,
  ItemRef,
  SubscriptionTarget,
  UrlCollectingPlugin,
} from '../../shared/sources/source-contract.js';

export interface ItemCaptureOptions {
  /** When the user explicitly requested this item; null for subscription collection. */
  explicitAt: string | null;
  documentStatus?: DocumentStatus;
  /** True when resuming a capture that already reached the save step. */
  savedEarlier?: boolean;
  publishedNotBefore?: string;
  subscription?: SubscriptionTarget;
  signal?: AbortSignal;
  /** Runs after capture succeeds and before saving; returning false stops before saving. */
  beforeSave?: (captured: CapturedItem) => Promise<boolean> | boolean;
  /** Runs right after the new document is saved and before indexing starts. */
  onSaved?: (document: SavedDocument) => Promise<void> | void;
  /** Runs right before indexing starts, for both newly saved and already-existing documents. */
  beforeIndex?: (document: SavedDocument) => Promise<void> | void;
}

export type ItemCaptureOutcome =
  | {
    kind: 'captured';
    outcome: 'created' | 'existing';
    document: SavedDocument;
    indexed: true;
  }
  | {
    kind: 'captured';
    outcome: 'created' | 'existing';
    document: SavedDocument;
    indexed: false;
    indexMessage: string;
  }
  | {
    kind: 'skipped';
    reason: 'deleted' | 'out_of_range';
  }
  | {
    kind: 'aborted';
  };

/** Captures a single item via a URL-collecting plugin and saves and indexes it in a document collector. */
export class ItemCapturer {
  constructor(
    private readonly plugin: UrlCollectingPlugin,
    private readonly documents: DocumentCollector,
  ) {}

  async capture(ref: ItemRef, options: ItemCaptureOptions): Promise<ItemCaptureOutcome> {
    const key = { sourceType: this.plugin.id, sourceId: ref.key };
    try {
      let document = await this.documents.findExisting(key);
      let outcome: 'created' | 'existing' = document && options.savedEarlier ? 'created' : 'existing';
      if (!document && await this.documents.isDeletedFor(key, { explicitAt: options.explicitAt })) {
        return { kind: 'skipped', reason: 'deleted' };
      }
      if (!document) {
        const captured = await this.plugin.urlCollection.captureItem(ref, {
          ...(options.publishedNotBefore ? { publishedNotBefore: options.publishedNotBefore } : {}),
          ...(options.subscription ? { subscription: options.subscription } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (options.beforeSave && !(await options.beforeSave(captured))) {
          return { kind: 'aborted' };
        }
        const saved = await this.documents.save({ sourceType: this.plugin.id, ...captured }, {
          explicitAt: options.explicitAt,
          status: options.documentStatus ?? 'published',
        });
        document = saved.document;
        outcome = 'created';
        await options.onSaved?.(document);
      }
      await options.beforeIndex?.(document);
      const index = await this.documents.index(document);
      if (index.indexed) {
        return { kind: 'captured', outcome, document, indexed: true };
      }
      if ('deleted' in index) {
        return { kind: 'skipped', reason: 'deleted' };
      }
      return {
        kind: 'captured',
        outcome,
        document,
        indexed: false,
        indexMessage: index.message,
      };
    } catch (error) {
      if (error instanceof CollectorError && error.code === 'out_of_range') {
        return { kind: 'skipped', reason: 'out_of_range' };
      }
      if (error instanceof CollectorError && error.code === 'document_deleted') {
        return { kind: 'skipped', reason: 'deleted' };
      }
      throw error;
    }
  }
}
